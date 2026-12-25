import { id } from '@cubicecho/server-kit/columns';
import { bigint, index, integer, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { documents } from './documents.ts';
import { users } from './users.ts';

/** Who added a version of a document. */
export const DocumentVersionCreator = {
  /** The owner, in the app: an upload, or a scan of a bucket. */
  Owner: 'owner',
  /** An MCP client, with one of the owner's API keys. */
  Mcp: 'mcp',
} as const;
/** One of the makers in `DocumentVersionCreator`. */
export type DocumentVersionCreator = (typeof DocumentVersionCreator)[keyof typeof DocumentVersionCreator];

/** The column's enum, over the same words as `DocumentVersionCreator`. */
export const documentVersionCreator = pgEnum('document_version_creator', [
  DocumentVersionCreator.Owner,
  DocumentVersionCreator.Mcp,
]);

/**
 * One set of bytes a document has had, in the document's bucket. Every document has a version 1, made with it.
 * The one it serves is `documents.live_version_id`, whose key, size, hash and type the document's own columns copy.
 */
export const documentVersions = pgTable(
  'document_versions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    // Counts from 1 within the document.
    number: integer('number').notNull(),
    // `<objectId>-v<number>-<sanitized filename>` (server/src/documents/keys.ts), or wherever a scanned file already was.
    objectKey: text('object_key').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    // Hex. Null until the upload has finished, and for a scanned file, whose bytes the server never read.
    sha256: text('sha256'),
    contentType: text('content_type').notNull(),
    label: text('label'),
    createdBy: documentVersionCreator('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // Set once the sweeper has chosen the version to go. Its object may still be in the bucket until the row is deleted.
    prunedAt: timestamp('pruned_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_document_versions_user_id').on(table.userId),
    // Also the document_id foreign key's index: a document's versions, in order.
    uniqueIndex('uq_document_versions_document_id_number').on(table.documentId, table.number),
  ],
);

/** A document's version as read. */
export type DocumentVersion = typeof documentVersions.$inferSelect;
/** A document's version as inserted. */
export type NewDocumentVersion = typeof documentVersions.$inferInsert;
