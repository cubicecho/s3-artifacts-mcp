import type { Document } from '@cubicecho/s3-artifacts-mcp-db/schema';
import type { Context } from '../core/context.ts';
import { ErrorCode, errorMessage, requireAuth, withCode } from '../core/errors.ts';
import { describeStorageError } from '../storage/storage.ts';
import { bucketStorageFor } from './bucket-storage.ts';
import { findOwnedDocument, ownDocument } from './rows.ts';
import { deleteEmptiedDocument, listVersions } from './versions.ts';

// Deleting a document: the object of each of its versions, then its row. An update may go live, or a re-key give a
// version another key, while the objects are being deleted, so the row goes only once every version it has left is at
// a key already deleted, and until then the rest are listed and deleted again.

/**
 * Deletes one of the caller's documents, with every version's object.
 *
 * @param ctx - The request.
 * @param id - The document's id, as sent.
 * @throws NOT_FOUND for a document that is missing or someone else's.
 * @throws BAD_USER_INPUT when the bucket's secret no longer decrypts.
 * @throws STORAGE_ERROR when the bucket refuses a delete, which leaves the live version whole.
 */
export async function deleteDocument(ctx: Context, id: string): Promise<void> {
  const userId = requireAuth(ctx);
  let deletedKeys: ReadonlySet<string> = new Set();
  let document: Document | null = await ownDocument(ctx, id);
  while (document !== null) {
    const newlyDeleted = await deleteObjects(ctx, document, deletedKeys);
    deletedKeys = new Set([...deletedKeys, ...newlyDeleted]);
    const isGone = await deleteEmptiedDocument(ctx.db, document.id, deletedKeys);
    if (isGone) {
      return;
    }
    document = await findOwnedDocument(ctx.db, userId, id);
  }
}

/**
 * Deletes the objects of a document's versions that are not deleted yet.
 *
 * @param ctx - The request.
 * @param document - The document as it was read.
 * @param deletedKeys - The keys already deleted, which are passed over.
 * @returns The keys deleted here.
 * @throws BAD_USER_INPUT when the bucket's secret no longer decrypts.
 * @throws STORAGE_ERROR when the bucket refuses a delete.
 */
async function deleteObjects(ctx: Context, document: Document, deletedKeys: ReadonlySet<string>): Promise<string[]> {
  const storage = await bucketStorageFor(ctx, document.bucketId);
  const versions = await listVersions(ctx.db, document.id);
  const older = versions.map(({ objectKey }) => objectKey).filter((objectKey) => objectKey !== document.objectKey);
  const remaining = [...older, document.objectKey].filter((objectKey) => !deletedKeys.has(objectKey));
  const newlyDeleted: string[] = [];
  // One key per call, which every service takes, and the served one last, so a refusal leaves the document whole.
  for (const objectKey of remaining) {
    try {
      // Deleting a key with nothing at it succeeds, so a document whose object is already gone goes quietly.
      await storage.delete([objectKey]);
    } catch (error) {
      const { code } = describeStorageError(error);
      console.error(`[documents] could not delete an object of ${document.id}: ${errorMessage(error)}`);
      const deletedCount = deletedKeys.size + newlyDeleted.length;
      const soFar =
        deletedCount === 0
          ? 'Nothing was deleted.'
          : `Only ${deletedCount} of its older versions were deleted. Try again for the rest.`;
      throw withCode(
        `The bucket refused to delete the file${code === null ? '' : ` (${code})`}. ${soFar}`,
        ErrorCode.StorageError,
        { errorCode: code },
      );
    }
    newlyDeleted.push(objectKey);
  }
  return newlyDeleted;
}
