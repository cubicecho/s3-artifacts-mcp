import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import {
  type Document,
  DocumentStatus,
  type DocumentVersion,
  type DocumentVersionCreator,
  documents,
  documentVersions,
  type NewDocument,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';

// A document's versions and its live one. The document's own key, size, type and hash are a copy of its live
// version's (version 1's while it is pending), so every write that changes either side changes both, in one
// transaction that takes the document's row before its versions'.

/** The number of the version a document is made with. */
export const FIRST_VERSION = 1;

/** The id of version 1 of the document an `UPDATE documents` is changing. */
const firstVersionId = sql`(
  select v.id from document_versions v where v.document_id = ${documents.id} and v.number = ${FIRST_VERSION}
)`;

/**
 * Inserts documents, each with its version 1, which is live at once for a ready one.
 *
 * @param db - The database.
 * @param rows - The documents. At least one.
 * @param createdBy - Who is adding them.
 * @returns The documents inserted, in no particular order.
 *
 * @remarks
 * A document whose key another one in its bucket is already at is passed over.
 */
export function insertDocuments(
  db: DB,
  rows: readonly NewDocument[],
  createdBy: DocumentVersionCreator,
): Promise<Document[]> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(documents)
      .values([...rows])
      .onConflictDoNothing({ target: [documents.bucketId, documents.objectKey] })
      .returning();
    if (inserted.length === 0) {
      return [];
    }
    await tx.insert(documentVersions).values(
      inserted.map(({ id, userId, objectKey, size, sha256, contentType, createdAt }) => ({
        userId,
        documentId: id,
        number: FIRST_VERSION,
        objectKey,
        size,
        sha256,
        contentType,
        createdBy,
        createdAt,
      })),
    );
    const readyIds = inserted.filter(({ status }) => status === DocumentStatus.Ready).map(({ id }) => id);
    if (readyIds.length === 0) {
      return inserted;
    }
    const pending = inserted.filter(({ status }) => status !== DocumentStatus.Ready);
    const live = await tx
      .update(documents)
      .set({ liveVersionId: firstVersionId, updatedAt: sql`${documents.updatedAt}` })
      .where(inArray(documents.id, readyIds))
      .returning();
    return [...pending, ...live];
  });
}

/**
 * Makes a pending document `ready` once its bytes are in its bucket, with its version 1 live, guarded on
 * `pending_upload`.
 *
 * @param db - The database.
 * @param id - The document.
 * @param sha256 - The hex SHA-256 of the bytes stored.
 * @returns The ready document, or null when it was deleted meanwhile or was ready already.
 */
export function markReady(db: DB, id: string, sha256: string): Promise<Document | null> {
  return db.transaction(async (tx) => {
    const [ready] = await tx
      .update(documents)
      .set({ sha256, status: DocumentStatus.Ready, liveVersionId: firstVersionId })
      .where(and(eq(documents.id, id), eq(documents.status, DocumentStatus.PendingUpload)))
      .returning();
    if (ready === undefined) {
      return null;
    }
    await tx.update(documentVersions).set({ sha256 }).where(eq(documentVersions.documentId, id));
    return ready;
  });
}

/**
 * Lists a document's versions.
 *
 * @param db - The database.
 * @param documentId - The document, already checked to be the caller's.
 * @returns Its versions, oldest first. Empty once the document is deleted.
 */
export function listVersions(db: DB, documentId: string): Promise<DocumentVersion[]> {
  return db
    .select()
    .from(documentVersions)
    .where(eq(documentVersions.documentId, documentId))
    .orderBy(asc(documentVersions.number));
}

/**
 * Points a version at another key in its bucket, and its document with it when the version is live, guarded on the
 * key the version was read at.
 *
 * @param db - The database.
 * @param version - The version as it was read.
 * @param toKey - The key its bytes are at now.
 * @returns Whether it was still at that key. False when it was deleted or given another key meanwhile.
 */
export function switchVersionKey(
  db: DB,
  version: Pick<DocumentVersion, 'id' | 'documentId' | 'objectKey'>,
  toKey: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Locked, so which version is live cannot change before both rows have.
    const [document] = await tx
      .select({ liveVersionId: documents.liveVersionId })
      .from(documents)
      .where(eq(documents.id, version.documentId))
      .for('update');
    const switched = await tx
      .update(documentVersions)
      .set({ objectKey: toKey })
      .where(and(eq(documentVersions.id, version.id), eq(documentVersions.objectKey, version.objectKey)))
      .returning({ id: documentVersions.id });
    if (switched.length === 0) {
      return false;
    }
    const isLive = document?.liveVersionId === version.id;
    if (isLive) {
      await tx.update(documents).set({ objectKey: toKey }).where(eq(documents.id, version.documentId));
    }
    return true;
  });
}
