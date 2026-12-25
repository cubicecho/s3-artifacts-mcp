import {
  type Document,
  DocumentMoveState,
  DocumentStatus,
  type DocumentVersion,
  documentMoves,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { and, eq, ne } from 'drizzle-orm';
import type { Context } from '../core/context.ts';
import { conflict, ErrorCode, errorMessage, withCode } from '../core/errors.ts';
import { describeStorageError, type ObjectHead } from '../storage/storage.ts';
import { bucketStorageFor } from './bucket-storage.ts';
import { ownVersion } from './rows.ts';
import { makeVersionLive } from './versions.ts';

// Going back to an earlier version of a document, or forward again: only which version is live changes. The bytes of
// every version stay where they are, so nothing is copied and every share link keeps the version it was made for.

/**
 * Whether a document is on its way to another bucket.
 *
 * @param ctx - The request.
 * @param documentId - The document, already checked to be the caller's.
 * @returns True while a move of it is under way. One that failed is over.
 */
async function isMoving(ctx: Context, documentId: string): Promise<boolean> {
  const moves = await ctx.db
    .select({ id: documentMoves.id })
    .from(documentMoves)
    .where(and(eq(documentMoves.documentId, documentId), ne(documentMoves.state, DocumentMoveState.Failed)));
  return moves.length > 0;
}

/**
 * Asks a document's bucket for the file of one of its versions.
 *
 * @param ctx - The request.
 * @param document - The document.
 * @param version - The version.
 * @returns What is at the version's key, or null when nothing is.
 * @throws BAD_USER_INPUT when the bucket's secret no longer decrypts.
 * @throws STORAGE_ERROR when the bucket refuses to say.
 */
async function headVersion(ctx: Context, document: Document, version: DocumentVersion): Promise<ObjectHead | null> {
  const storage = await bucketStorageFor(ctx, document.bucketId);
  try {
    return await storage.head(version.objectKey);
  } catch (error) {
    const { code } = describeStorageError(error);
    console.error(`[documents] could not check version ${version.number} of ${document.id}: ${errorMessage(error)}`);
    throw withCode(
      `The bucket could not be checked for the file${code === null ? '' : ` (${code})`}. Nothing was changed.`,
      ErrorCode.StorageError,
      { errorCode: code },
    );
  }
}

/**
 * Makes one of the versions of the caller's document the one it serves.
 *
 * @param ctx - The request.
 * @param id - The version's id, as sent.
 * @returns The document, serving that version.
 * @throws NOT_FOUND for a version that is missing or someone else's.
 * @throws CONFLICT for a document still uploading, being moved, or changed while this ran.
 * @throws CONFLICT for a version whose file is not in the bucket.
 * @throws BAD_USER_INPUT when the bucket's secret no longer decrypts.
 * @throws STORAGE_ERROR when the bucket cannot be checked for the file.
 */
export async function setLiveVersion(ctx: Context, id: string): Promise<Document> {
  const { version, document } = await ownVersion(ctx, id);
  const isUploading = document.status !== DocumentStatus.Ready;
  if (isUploading) {
    throw conflict('The upload has not finished, so there is no version to make live yet.');
  }
  const isAlreadyLive = document.liveVersionId === version.id;
  if (isAlreadyLive) {
    return document;
  }
  const isOnTheMove = await isMoving(ctx, document.id);
  if (isOnTheMove) {
    throw conflict('The document is being moved to another bucket. Try again once it is there.');
  }
  const stored = await headVersion(ctx, document, version);
  if (stored === null) {
    throw conflict(`The file of version ${version.number} is not in the bucket, so it cannot be made live.`);
  }
  const live = await makeVersionLive(ctx.db, document, version.id);
  if (live === null) {
    throw conflict('The document changed while the version was being made live. Try again.');
  }
  return live;
}
