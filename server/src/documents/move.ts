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
import { badInput, conflict, notFound } from '../core/errors.ts';
import { bucketStorageFor } from './bucket-storage.ts';
import { reachableBucket } from './create.ts';
import { objectKeyFor } from './keys.ts';
import { DOCUMENT_NOT_FOUND, ownDocument } from './rows.ts';
import { listVersions } from './versions.ts';

// Asking for a document to be moved to another bucket. The work is the mover's (mover.ts), after the answer.

/**
 * Starts moving one of the caller's documents to another of their buckets.
 *
 * @param ctx - The request.
 * @param id - The document, as sent.
 * @param bucketId - The bucket to move it to, as sent.
 * @returns The document, still where it was.
 * @throws NOT_FOUND for a document or bucket that is missing or someone else's; CONFLICT for a document still
 *   uploading, already being moved, or with more than one version; BAD_USER_INPUT for the bucket it is in, or a
 *   bucket whose secret no longer decrypts.
 */
export async function moveDocument(ctx: Context, id: string, bucketId: string): Promise<Document> {
  const document = await ownDocument(ctx, id);
  const isUploading = document.status !== DocumentStatus.Ready;
  if (isUploading) {
    throw conflict('The upload has not finished, so there is nothing to move yet.');
  }
  const versions = await listVersions(ctx.db, document.id);
  if (versions.length === 0) {
    // Deleted since it was read.
    throw notFound(DOCUMENT_NOT_FOUND);
  }
  const [version, ...others] = versions;
  // A move names one object.
  if (others.length > 0) {
    throw conflict('A document with more than one version cannot be moved to another bucket yet.');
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
    toKey: objectKeyFor(randomUUID(), version.number, document.filename),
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
