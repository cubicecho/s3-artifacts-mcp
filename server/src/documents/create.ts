import { randomUUIDv7 } from 'node:crypto';
import {
  type Bucket,
  type Document,
  DocumentStatus,
  type DocumentVersionCreator,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { z } from 'zod';
import { describeBytes, readAppSettings, uploadLimitOf } from '../app-settings/app-settings.ts';
import { ownBucket } from '../buckets/resolvers.ts';
import type { Context } from '../core/context.ts';
import { DOCUMENT_DEFAULTS } from '../core/defaults.ts';
import { badInput, requireAuth } from '../core/errors.ts';
import { SecretPurpose } from '../core/secrets.ts';
import { parseOrThrow } from '../core/validation.ts';
import { objectKeyFor } from './keys.ts';
import { FIRST_VERSION, insertDocuments } from './versions.ts';

// How a document comes into being: a `pending_upload` row in a bucket the caller names, made before
// its bytes exist. The bytes then arrive through `PUT /api/documents/:id/content` (upload.ts), which
// makes it `ready`, or the sweeper drops it. Every upload names its bucket: there is no default one.

/** The type a document is stored as when the upload names none. */
export const DEFAULT_CONTENT_TYPE = 'application/octet-stream';
/** Control characters, which a filename never needs and a header cannot carry. */
const CONTROL_CHARACTERS = /\p{Cc}/u;
/** A MIME type with optional parameters: `type/subtype; name=value`. Nothing a header could be split on. */
const CONTENT_TYPE = /^[\w.+-]+\/[\w.+-]+(?:\s*;\s*[\w.+-]+=(?:[\w.+-]+|"[^"\\\p{Cc}]*"))*$/u;
/** A file's extension, as `titleFromFilename` drops it. */
const EXTENSION = /\.[^./\\]+$/;

const { titleMaxLength, filenameMaxLength, contentTypeMaxLength } = DOCUMENT_DEFAULTS;

/** A title, for a new document or a rename. */
export const titleSchema = z
  .string()
  .trim()
  .min(1, 'Title cannot be empty.')
  .max(titleMaxLength, `A title can be at most ${titleMaxLength} characters.`);

/** A filename, for an upload or a file a scan found. */
export const filenameSchema = z
  .string()
  .trim()
  .min(1, 'Filename cannot be empty.')
  .max(filenameMaxLength, `A filename can be at most ${filenameMaxLength} characters.`)
  .refine((filename) => CONTROL_CHARACTERS.test(filename) === false, 'A filename cannot contain control characters.');

const contentTypeSchema = z
  .string()
  .nullish()
  .transform((value) => value?.trim() ?? '')
  .pipe(
    z.union([
      z.literal('').transform(() => DEFAULT_CONTENT_TYPE),
      z
        .string()
        .max(contentTypeMaxLength, 'The content type is too long.')
        .regex(CONTENT_TYPE, 'The content type is not a MIME type (`type/subtype`).'),
    ]),
  );

/**
 * A file's size, checked against an upload cap.
 *
 * @param maxBytes - The largest file accepted, in bytes.
 * @returns The schema.
 */
function sizeSchema(maxBytes: number) {
  return z
    .number()
    .int('The size must be a whole number of bytes.')
    .positive('The file is empty.')
    .max(maxBytes, `The file is larger than the ${describeBytes(maxBytes)} upload limit.`);
}

/**
 * Refuses new contents for a document that are empty or past the owner's upload limit.
 *
 * @param ctx - The request.
 * @param size - Their length, in bytes.
 * @throws BAD_USER_INPUT when they are.
 */
export async function requireUploadSize(ctx: Context, size: number): Promise<void> {
  const limit = uploadLimitOf(await readAppSettings(ctx.db, requireAuth(ctx)));
  parseOrThrow(sizeSchema(limit), size);
}

/**
 * What a new upload declares, checked against an upload cap.
 *
 * @param maxBytes - The largest file accepted, in bytes.
 * @returns The schema.
 */
function uploadSchema(maxBytes: number) {
  return z.object({
    filename: filenameSchema,
    contentType: contentTypeSchema,
    size: sizeSchema(maxBytes),
  });
}

/** What `createDocumentUpload` is sent. */
export interface DocumentUploadInput {
  bucketId: string;
  filename: string;
  contentType?: string | null;
  size: number;
}

/**
 * The title a file gets: its name without the extension.
 *
 * @param filename - The file's name.
 * @returns A title, cut to the longest a title may be. The whole name when it is only an extension.
 */
export function titleFromFilename(filename: string): string {
  const withoutExtension = filename.replace(EXTENSION, '').trim();
  return (withoutExtension === '' ? filename : withoutExtension).slice(0, titleMaxLength);
}

/**
 * Loads a bucket of the caller's whose secret still opens, so it can be reached now: for an upload or a scan.
 *
 * @param ctx - The request.
 * @param bucketId - The bucket as sent.
 * @param doing - What cannot happen without the secret, for the message: "uploaded to", "scanned".
 * @returns The bucket.
 * @throws NOT_FOUND when it is missing or someone else's; BAD_USER_INPUT when its secret no longer decrypts.
 */
export async function reachableBucket(ctx: Context, bucketId: string, doing: string): Promise<Bucket> {
  const bucket = await ownBucket(ctx, bucketId);
  const isSecretReadable = ctx.secrets.canOpen(bucket.secretAccessKeyEnc, SecretPurpose.BucketSecret);
  if (isSecretReadable === false) {
    throw badInput(
      `The stored secret for ${bucket.name} can no longer be decrypted, so it cannot be ${doing}. ` +
        'Enter it again in Settings → Buckets.',
    );
  }
  return bucket;
}

/**
 * Inserts a `pending_upload` row, with its version 1, for a file about to be sent.
 *
 * @param ctx - The request.
 * @param input - The bucket, filename, type and size, as sent.
 * @param createdBy - Who is uploading it: the owner in the app, or an MCP client.
 * @returns The row. Its bytes go to `PUT /api/documents/<id>/content`.
 * @throws BAD_USER_INPUT for a bad filename or type, an empty file, one over the owner's upload limit, or a bucket whose secret
 *   is unreadable; NOT_FOUND for a bucket that is missing or someone else's.
 */
export async function createPendingDocument(
  ctx: Context,
  input: DocumentUploadInput,
  createdBy: DocumentVersionCreator,
): Promise<Document> {
  const userId = requireAuth(ctx);
  const limit = uploadLimitOf(await readAppSettings(ctx.db, userId));
  const { filename, contentType, size } = parseOrThrow(uploadSchema(limit), input);
  const bucket = await reachableBucket(ctx, input.bucketId, 'uploaded to');
  const id = randomUUIDv7();
  const [row] = await insertDocuments(
    ctx.db,
    [
      {
        id,
        userId,
        bucketId: bucket.id,
        title: titleFromFilename(filename),
        filename,
        objectKey: objectKeyFor(id, FIRST_VERSION, filename),
        contentType,
        size,
        status: DocumentStatus.PendingUpload,
      },
    ],
    createdBy,
  );
  return row;
}
