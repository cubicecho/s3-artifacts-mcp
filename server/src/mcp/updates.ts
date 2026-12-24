import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import {
  type Bucket,
  type Document,
  type DocumentVersion,
  DocumentVersionCreator,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { describeBytes } from '../app-settings/app-settings.ts';
import type { Context } from '../core/context.ts';
import { MCP_DEFAULTS } from '../core/defaults.ts';
import { errorMessage } from '../core/errors.ts';
import { bucketStorageFor } from '../documents/bucket-storage.ts';
import { requireUploadSize } from '../documents/create.ts';
import { claimVersion, dropVersion, makeVersionLive } from '../documents/versions.ts';
import type { Storage } from '../storage/storage.ts';
import { bucketVersionNumbers, readyBucketDocument } from './access.ts';
import { isTextLike, mayBeUtf8, utf8ContentType } from './content-types.ts';
import { applyEdits, type TextEdit } from './edits.ts';
import { HEX, inlineBody, SHA256, storageFailure } from './uploads.ts';

// How an agent changes a text document in place (`update_document`): the new text becomes the document's next
// version, and goes live only while the version the agent started from still is. The version's row comes before its
// object, as a new document's does, and an update that fails or loses a race removes both.

const { inlineUploadBytes } = MCP_DEFAULTS;

/** What `update_document` changes. */
export interface TextUpdate {
  /** The number of the version the change was made from. */
  baseVersion: number;
  /** The whole new text. Exactly one of this and `edits` is given. */
  text?: string;
  /** Replacements in the live version's text. */
  edits?: readonly TextEdit[];
  /** A note on the new version. */
  label?: string;
}

/** An update was made from a version that is not live, or stopped being live while the update ran. */
export class StaleVersionError extends Error {
  override readonly name = 'StaleVersionError';
  /** The document as it is now. */
  readonly document: Document;

  /**
   * @param document - The document as it is now.
   * @param liveVersion - The number of the version it serves.
   * @param baseVersion - The number of the version the update was made from.
   */
  constructor(document: Document, liveVersion: number | undefined, baseVersion: number) {
    super(
      `Version ${liveVersion} is live, and this update was made from version ${baseVersion}. Nothing was changed. ` +
        `Merge your change into the live text and call update_document again with baseVersion ${liveVersion}.`,
    );
    this.document = document;
  }
}

/**
 * The error for a document that is not serving the version an update was made from.
 *
 * @param ctx - The call.
 * @param bucket - The endpoint's bucket.
 * @param id - The document, as the agent sent it.
 * @param baseVersion - The version the update was made from.
 * @returns The error to throw.
 * @throws When the document is not in the bucket any more.
 */
async function staleVersion(ctx: Context, bucket: Bucket, id: string, baseVersion: number): Promise<StaleVersionError> {
  const document = await readyBucketDocument(ctx.db, bucket, id);
  return new StaleVersionError(document, await liveVersionOf(ctx, bucket, document), baseVersion);
}

/**
 * The number of the version a document was serving when it was read.
 *
 * @param ctx - The call.
 * @param bucket - The endpoint's bucket.
 * @param document - The ready document.
 * @returns The number, or undefined when the document has been deleted since.
 */
async function liveVersionOf(ctx: Context, bucket: Bucket, document: Document): Promise<number | undefined> {
  const [number] = (await bucketVersionNumbers(ctx.db, bucket, [document])).values();
  return number;
}

/**
 * Reads a document's text to edit it.
 *
 * @param storage - Its bucket.
 * @param document - The document, of a text type.
 * @returns Its text, with any byte order mark kept.
 * @throws When it is too large to edit, the bucket refuses the read, or its bytes are not UTF-8.
 */
async function readText(storage: Storage, document: Document): Promise<string> {
  const isTooLargeToEdit = document.size > inlineUploadBytes;
  if (isTooLargeToEdit) {
    throw new Error(
      `The document is ${describeBytes(document.size)}; update_document edits at most ${describeBytes(inlineUploadBytes)}.`,
    );
  }
  let bytes: Buffer;
  try {
    bytes = await buffer(await storage.getStream(document.objectKey));
  } catch (error) {
    throw storageFailure('The document could not be read from the bucket', error);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('The document is not UTF-8, so edits could damage it. Send the whole new `text` instead.');
  }
}

/**
 * Refuses a document whose type `update_document` cannot write.
 *
 * @param document - The document.
 * @throws When it is not text, or its type names a charset other than UTF-8.
 */
function requireUtf8Text({ contentType }: Document): void {
  if (!isTextLike(contentType)) {
    throw new Error(`update_document changes text only, and this is a ${contentType} file. Upload a new document.`);
  }
  if (!mayBeUtf8(contentType)) {
    throw new Error(`update_document writes UTF-8 only, and this is ${contentType}. Upload a new document.`);
  }
}

/**
 * Removes a claimed version that did not go live, with any object at its key.
 *
 * @param ctx - The call.
 * @param storage - The document's bucket.
 * @param version - The version.
 *
 * @remarks
 * The row goes first: the database refuses to drop a live version, and then its object stays too. What cannot be
 * removed is logged.
 */
async function discardVersion(ctx: Context, storage: Storage, version: DocumentVersion): Promise<void> {
  try {
    const droppedKey = await dropVersion(ctx.db, version.id);
    await storage.delete([droppedKey ?? version.objectKey]);
  } catch (error) {
    console.error(`[mcp] could not remove version ${version.number} of ${version.documentId}: ${errorMessage(error)}`);
  }
}

/**
 * Changes a text document: stores the new text as its next version and makes that live.
 *
 * @param ctx - The call, as the key's owner.
 * @param bucket - The endpoint's bucket, already found writable.
 * @param id - The document, as the agent sent it.
 * @param update - The new text or the edits, and the version they were made from.
 * @returns The document, serving the new version.
 * @throws {@link StaleVersionError} When `baseVersion` is not live, or stops being live while this runs.
 * @throws When there is no such document, it is not UTF-8 text, or an edit does not match one place.
 * @throws When the new text is empty or past a limit, or the bucket refuses the PUT.
 */
export async function updateText(ctx: Context, bucket: Bucket, id: string, update: TextUpdate): Promise<Document> {
  const { baseVersion, text, edits, label } = update;
  const isOneGiven = (text === undefined) !== (edits === undefined);
  if (!isOneGiven) {
    throw new Error('Pass either `text`, the whole new text, or `edits` to the live version. Nothing was changed.');
  }
  const base = await readyBucketDocument(ctx.db, bucket, id);
  requireUtf8Text(base);
  const isStale = (await liveVersionOf(ctx, bucket, base)) !== baseVersion;
  if (isStale) {
    throw await staleVersion(ctx, bucket, id, baseVersion);
  }

  const storage = await bucketStorageFor(ctx, bucket.id);
  const changed = text ?? applyEdits(await readText(storage, base), edits ?? []);
  const body = inlineBody(changed, 'update_document', 'Nothing was changed.');
  await requireUploadSize(ctx, body.length);

  const contentType = utf8ContentType(base.contentType);
  const version = await claimVersion(ctx.db, base, {
    size: body.length,
    sha256: createHash(SHA256).update(body).digest(HEX),
    contentType,
    label: label ?? null,
    createdBy: DocumentVersionCreator.Mcp,
  });
  if (version === null) {
    throw await staleVersion(ctx, bucket, id, baseVersion);
  }
  try {
    await storage.upload(version.objectKey, body, { contentType, size: body.length });
  } catch (error) {
    console.error(`[mcp] update of ${base.id} failed: ${errorMessage(error)}`);
    await discardVersion(ctx, storage, version);
    throw storageFailure('The bucket refused the update, and nothing was changed', error);
  }
  let live: Document | null;
  try {
    live = await makeVersionLive(ctx.db, base, version.id);
  } catch (error) {
    await discardVersion(ctx, storage, version);
    throw error;
  }
  if (live === null) {
    await discardVersion(ctx, storage, version);
    throw await staleVersion(ctx, bucket, id, baseVersion);
  }
  return live;
}
