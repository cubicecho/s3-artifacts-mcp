import { randomUUIDv7 } from 'node:crypto';
import { bigint, index, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { buckets } from './buckets.ts';
import { documents } from './documents.ts';
import { users } from './users.ts';

/** How far a move of a document to another bucket has got. A finished one has no row. */
export const DocumentMoveState = {
  /** The bytes are on their way, or waiting their turn. The document is still the old object. */
  Copying: 'copying',
  /** The document is the new object, and the old one is being deleted. */
  Deleting: 'deleting',
  /** The move did not work, and what it copied is being deleted. The document is the old object. */
  Cleaning: 'cleaning',
  /** The move did not work, and left nothing behind. Kept so the owner can be told why. */
  Failed: 'failed',
} as const;
/** One of the states in `DocumentMoveState`. */
export type DocumentMoveState = (typeof DocumentMoveState)[keyof typeof DocumentMoveState];

/** The column's enum, over the same words as `DocumentMoveState`. */
export const documentMoveState = pgEnum('document_move_state', [
  DocumentMoveState.Copying,
  DocumentMoveState.Deleting,
  DocumentMoveState.Cleaning,
  DocumentMoveState.Failed,
]);

/**
 * A document on its way to another bucket (server/src/documents/mover.ts). The row is made before any byte is
 * copied and names both objects, so a server that dies part way can tell which one to delete.
 */
export const documentMoves = pgTable(
  'document_moves',
  {
    id: uuid('id')
      .primaryKey()
      .$defaultFn(() => randomUUIDv7()),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    // Null once the document is deleted: the row stays until the objects it names are dealt with.
    documentId: uuid('document_id').references(() => documents.id, { onDelete: 'set null' }),
    // Cascade reaches only failed moves: deleteBucket refuses while one is running.
    fromBucketId: uuid('from_bucket_id')
      .notNull()
      .references(() => buckets.id, { onDelete: 'cascade' }),
    toBucketId: uuid('to_bucket_id')
      .notNull()
      .references(() => buckets.id, { onDelete: 'cascade' }),
    fromKey: text('from_key').notNull(),
    toKey: text('to_key').notNull(),
    state: documentMoveState('state').notNull().default(DocumentMoveState.Copying),
    bytesCopied: bigint('bytes_copied', { mode: 'number' }).notNull().default(0),
    // Why it did not work, in words the owner reads.
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('idx_document_moves_user_id').on(table.userId),
    // One move per document at a time. A new one takes the place of one that failed.
    uniqueIndex('uq_document_moves_document_id').on(table.documentId),
    index('idx_document_moves_from_bucket_id').on(table.fromBucketId),
    index('idx_document_moves_to_bucket_id').on(table.toBucketId),
  ],
);

/** A move as read. */
export type DocumentMove = typeof documentMoves.$inferSelect;
/** A move as inserted. */
export type NewDocumentMove = typeof documentMoves.$inferInsert;
