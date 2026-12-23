import { randomUUID, randomUUIDv7 } from 'node:crypto';
import {
  type Document,
  DocumentMoveState,
  DocumentStatus,
  documentMoves,
  type NewDocumentMove,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { and, eq } from 'drizzle-orm';
import type { Context } from '../core/context.ts';
import { badInput, conflict } from '../core/errors.ts';
import { bucketStorageFor } from './bucket-storage.ts';
import { reachableBucket } from './create.ts';
import { objectKeyFor } from './keys.ts';
import { ownDocument } from './rows.ts';
import { FIRST_VERSION } from './versions.ts';

// Asking for a document to be moved to another bucket. The work is the mover's (mover.ts), after the answer.

/**
 * Starts moving one of the caller's documents to another of their buckets.
 *
 * @param ctx - The request.
 * @param id - The document, as sent.
 * @param bucketId - The bucket to move it to, as sent.
 * @returns The document, still where it was.
 * @throws NOT_FOUND for a document or bucket that is missing or someone else's; CONFLICT for a document still
 *   uploading or already being moved; BAD_USER_INPUT for the bucket it is in, or a bucket whose secret no longer
 *   decrypts.
 */
export async function moveDocument(ctx: Context, id: string, bucketId: string): Promise<Document> {
  const document = await ownDocument(ctx, id);
  const isUploading = document.status !== DocumentStatus.Ready;
  if (isUploading) {
    throw conflict('The upload has not finished, so there is nothing to move yet.');
  }
  const target = await reachableBucket(ctx, bucketId, 'moved to');
  if (target.id === document.bucketId) {
    throw badInput(`The document is already in ${target.name}.`);
  }
  // Opened only to refuse now, rather than in the background, when its secret no longer decrypts.
  await bucketStorageFor(ctx, document.bucketId);

  const moveId = randomUUIDv7();
  const values = {
    id: moveId,
    userId: document.userId,
    documentId: document.id,
    fromBucketId: document.bucketId,
    toBucketId: target.id,
    fromKey: document.objectKey,
    // A key of its own, so every share link made for the old one reads as revoked.
    toKey: objectKeyFor(randomUUID(), FIRST_VERSION, document.filename),
    state: DocumentMoveState.Copying,
    bytesCopied: 0,
    error: null,
  } satisfies NewDocumentMove;
  await ctx.mover.start(moveId, async () => {
    const [move] = await ctx.db
      .insert(documentMoves)
      .values(values)
      .onConflictDoUpdate({
        target: documentMoves.documentId,
        set: values,
        setWhere: eq(documentMoves.state, DocumentMoveState.Failed),
      })
      .returning();
    if (move === undefined) {
      throw conflict('The document is already being moved.');
    }
    return move;
  });
  return document;
}

/**
 * Forgets a move that failed, once the owner has read why.
 *
 * @param ctx - The request.
 * @param id - The document, as sent.
 * @returns The document.
 * @throws NOT_FOUND for a document that is missing or someone else's. One with no failed move is left as it is.
 */
export async function dismissDocumentMove(ctx: Context, id: string): Promise<Document> {
  const document = await ownDocument(ctx, id);
  await ctx.db
    .delete(documentMoves)
    .where(
      and(
        eq(documentMoves.documentId, document.id),
        eq(documentMoves.userId, document.userId),
        eq(documentMoves.state, DocumentMoveState.Failed),
      ),
    );
  return document;
}
