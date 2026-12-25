import { randomUUID } from 'node:crypto';
import { type Document, DocumentStatus, type DocumentVersion } from '@cubicecho/s3-artifacts-mcp-db/schema';
import type { Context } from '../core/context.ts';
import { conflict, ErrorCode, errorMessage, withCode } from '../core/errors.ts';
import { describeStorageError, type Storage } from '../storage/storage.ts';
import { bucketStorageFor } from './bucket-storage.ts';
import { objectKeyFor } from './keys.ts';
import { ownDocument } from './rows.ts';
import { listVersions, switchVersionKey } from './versions.ts';

// "Revoke all links" (D5): a share link is a signature over a version's key, which the bucket checks and this
// database cannot take back, so the only way to stop every link at once is to move every version's object. Versions
// go one at a time, the live one first. For each the order is copy, then point the row at the copy, then delete the
// old object:
//
// - Copy first, so the row never names a key with nothing at it. A failed copy changes nothing.
// - The row next. Until it moves, the old key is still the version; once it has, every link signed for the old key
//   reads as revoked, because no version is at its `object_key`.
// - The old object last. Deleting it is what makes the old URLs answer 404. If the bucket refuses that delete, the
//   old links still work, so the version's re-key is undone: the row goes back to the old key, the copy is deleted,
//   and the owner is told. A link the app shows as revoked must really be dead. Deleting first would risk a version
//   whose row names an object that is gone.
//
// A version that isn't live may have nothing at its key: its upload is still running, or never finished. Links are only
// made for a live version, so it has none to revoke and is passed over.

/**
 * Deletes an object a re-key no longer needs, logging rather than throwing when the bucket refuses.
 *
 * @param storage - The document's bucket.
 * @param documentId - The document, for the log.
 * @param key - The key to delete.
 */
async function deleteCopy(storage: Storage, documentId: string, key: string): Promise<void> {
  try {
    await storage.delete([key]);
  } catch (error) {
    console.error(`[documents] re-key of ${documentId}: could not delete the copy at ${key}: ${errorMessage(error)}`);
  }
}

/**
 * Whether a version's bytes are in its bucket.
 *
 * @param storage - The document's bucket.
 * @param version - The version as it was read.
 * @param soFar - What the re-key has changed before this version, as the sentence that ends a refusal.
 * @returns Whether anything is at its key.
 * @throws STORAGE_ERROR when the bucket refuses to say.
 */
async function isStored(storage: Storage, version: DocumentVersion, soFar: string): Promise<boolean> {
  try {
    return (await storage.head(version.objectKey)) !== null;
  } catch (error) {
    const { code } = describeStorageError(error);
    console.error(`[documents] re-key of ${version.documentId}: the check failed: ${errorMessage(error)}`);
    throw withCode(
      `The bucket could not be checked for the file${code === null ? '' : ` (${code})`}. ${soFar}`,
      ErrorCode.StorageError,
      { errorCode: code },
    );
  }
}

/**
 * Moves one of the caller's documents to new keys in its bucket, every version of it, so every share link made for
 * it stops working.
 *
 * @param ctx - The request.
 * @param id - The document's id, as sent.
 * @returns The document at its new key.
 * @throws NOT_FOUND for a document that is missing or someone else's.
 * @throws CONFLICT for one still uploading, or re-keyed or deleted while this ran.
 * @throws BAD_USER_INPUT when the bucket's secret no longer decrypts.
 * @throws STORAGE_ERROR when the bucket refuses a check, a copy or an old object's delete.
 *
 * @remarks
 * A refusal leaves the version it was for unchanged, and its message says whether an earlier version's links were
 * already revoked.
 */
export async function rekeyDocument(ctx: Context, id: string): Promise<Document> {
  const document = await ownDocument(ctx, id);
  if (document.status !== DocumentStatus.Ready) {
    throw conflict('The upload has not finished, so the document has no links to revoke yet.');
  }
  const storage = await bucketStorageFor(ctx, document.bucketId);
  const versions = await listVersions(ctx.db, document.id);
  const isLive = (version: DocumentVersion): boolean => version.id === document.liveVersionId;
  const liveFirst = [...versions.filter(isLive), ...versions.filter((version) => !isLive(version))];
  let rekeyed = 0;
  // One at a time, so a refusal stops the rest with the live version done first.
  for (const version of liveFirst) {
    const soFar =
      rekeyed === 0
        ? 'Nothing was changed.'
        : `The links to ${rekeyed} of its ${versions.length} versions were already revoked. Try again for the rest.`;
    const hasNothingToRevoke = !isLive(version) && !(await isStored(storage, version, soFar));
    if (hasNothingToRevoke) {
      continue;
    }
    await rekeyVersion(ctx, storage, document, version, soFar);
    rekeyed += 1;
  }
  return ownDocument(ctx, document.id);
}

/**
 * Moves one version to a new key in its bucket.
 *
 * @param ctx - The request.
 * @param storage - The document's bucket.
 * @param document - The version's document.
 * @param version - The version as it was read.
 * @param soFar - What the re-key has changed before this version, as the sentence that ends a refusal.
 * @throws CONFLICT when the version changed or was deleted meanwhile.
 * @throws STORAGE_ERROR when the bucket refuses the copy or the old object's delete.
 *
 * @remarks
 * A refused copy or delete leaves the version as it was.
 */
async function rekeyVersion(
  ctx: Context,
  storage: Storage,
  document: Document,
  version: DocumentVersion,
  soFar: string,
): Promise<void> {
  const oldKey = version.objectKey;
  // A scanned file's key is wherever the owner put it; the new one is the app's own, at the bucket's top level.
  const newKey = objectKeyFor(randomUUID(), version.number, document.filename);

  try {
    await storage.copy(oldKey, newKey);
  } catch (error) {
    const { code } = describeStorageError(error);
    console.error(`[documents] re-key of ${document.id}: the copy failed: ${errorMessage(error)}`);
    throw withCode(
      `The bucket refused to copy the file${code === null ? '' : ` (${code})`}. ${soFar}`,
      ErrorCode.StorageError,
      { errorCode: code },
    );
  }

  let isSwitched: boolean;
  try {
    isSwitched = await switchVersionKey(ctx.db, version, newKey);
  } catch (error) {
    await deleteCopy(storage, document.id, newKey);
    throw error;
  }
  if (!isSwitched) {
    await deleteCopy(storage, document.id, newKey);
    throw conflict('The document changed while its links were being revoked. Try again.');
  }

  try {
    await storage.delete([oldKey]);
  } catch (error) {
    const { code } = describeStorageError(error);
    console.error(`[documents] re-key of ${document.id}: the old object's delete failed: ${errorMessage(error)}`);
    await undoSwitch(ctx, storage, version, newKey);
    throw withCode(
      `The bucket refused to delete the old file${code === null ? '' : ` (${code})`}, so its links could not be ` +
        `revoked. ${soFar}`,
      ErrorCode.StorageError,
      { errorCode: code },
    );
  }
}

/**
 * Puts a version back at its old key after the old object would not be deleted, and drops the copy, so the links
 * signed for the old key read as active again, which they are.
 *
 * @param ctx - The request.
 * @param storage - The document's bucket.
 * @param version - The version as it was, at its old key.
 * @param newKey - The key it was moved to.
 */
async function undoSwitch(ctx: Context, storage: Storage, version: DocumentVersion, newKey: string): Promise<void> {
  const { documentId, objectKey } = version;
  try {
    const isRestored = await switchVersionKey(ctx.db, { ...version, objectKey: newKey }, objectKey);
    if (!isRestored) {
      // Changed again meanwhile (deleted, or re-keyed by another request): the copy may be what it names now.
      return;
    }
  } catch (error) {
    console.error(`[documents] re-key of ${documentId}: could not move the row back: ${errorMessage(error)}`);
    return;
  }
  await deleteCopy(storage, documentId, newKey);
}
