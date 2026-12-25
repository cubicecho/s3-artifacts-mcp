import { randomUUIDv7 } from 'node:crypto';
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
import { and, asc, eq, inArray, max, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DOCUMENT_DEFAULTS } from '../core/defaults.ts';
import { objectKeyFor } from './keys.ts';

// A document's versions and its live one. The document's own key, size, type and hash are a copy of its live
// version's (version 1's while it is pending), so every write that changes either side changes both, in one
// transaction that takes the document's row before its versions'.

/** The number of the version a document is made with. */
export const FIRST_VERSION = 1;
const { versionLabelMaxLength } = DOCUMENT_DEFAULTS;
/** A version's number, as a caller sends it. No larger than its column holds. */
export const versionNumberSchema = z.int32().positive();
/** A version's label, as the owner types it: trimmed, and absent when blank. */
export const versionLabelSchema = z
  .string()
  .nullish()
  .transform((value) => value?.trim() ?? '')
  .pipe(z.string().max(versionLabelMaxLength, `A label can be at most ${versionLabelMaxLength} characters.`))
  .transform((value) => (value === '' ? null : value));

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
 * Finds a document's version by its number.
 *
 * @param db - The database.
 * @param documentId - The document, already checked to be one the caller may read.
 * @param number - The version's number, as sent.
 * @returns The version, or null when the document has none of that number, or it is not one.
 */
export async function findVersion(db: DB, documentId: string, number: unknown): Promise<DocumentVersion | null> {
  const parsed = versionNumberSchema.safeParse(number);
  if (!parsed.success) {
    return null;
  }
  const [version] = await db
    .select()
    .from(documentVersions)
    .where(and(eq(documentVersions.documentId, documentId), eq(documentVersions.number, parsed.data)));
  return version ?? null;
}

/**
 * A document as it reads in one of its versions, whichever is live.
 *
 * @param document - The document.
 * @param version - One of its versions.
 * @returns The document's row with that version's key, size, type and hash. Never to be written back.
 */
export function asVersion(document: Document, version: DocumentVersion): Document {
  const { objectKey, size, sha256, contentType } = version;
  return { ...document, objectKey, size, sha256, contentType };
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

/** What a new version of a document holds. */
export type VersionContents = Pick<DocumentVersion, 'size' | 'sha256' | 'contentType' | 'label' | 'createdBy'>;

/**
 * Locks a document's row while it still serves the version it was read with, in the bucket it was read in.
 *
 * @param tx - The transaction that holds the lock.
 * @param base - The document as it was read.
 * @returns Whether it does.
 */
async function lockUnchanged(tx: Pick<DB, 'select'>, base: Document): Promise<boolean> {
  const [current] = await tx
    .select({ liveVersionId: documents.liveVersionId, bucketId: documents.bucketId })
    .from(documents)
    .where(eq(documents.id, base.id))
    .for('update');
  return current?.liveVersionId === base.liveVersionId && current.bucketId === base.bucketId;
}

/**
 * Adds a document's next version before its bytes are in the bucket, without making it live.
 *
 * @param db - The database.
 * @param base - The ready document as it was read.
 * @param contents - What the version will hold.
 * @returns The version, or null when the document was deleted, moved or given another live version since.
 *
 * @remarks
 * Its row holds its key from here on, so a scan of the bucket passes over the object.
 */
export function claimVersion(db: DB, base: Document, contents: VersionContents): Promise<DocumentVersion | null> {
  return db.transaction(async (tx) => {
    const isUnchanged = await lockUnchanged(tx, base);
    if (!isUnchanged) {
      return null;
    }
    const [{ latest }] = await tx
      .select({ latest: max(documentVersions.number) })
      .from(documentVersions)
      .where(eq(documentVersions.documentId, base.id));
    const number = (latest ?? 0) + 1;
    const [version] = await tx
      .insert(documentVersions)
      .values({
        ...contents,
        userId: base.userId,
        documentId: base.id,
        number,
        objectKey: objectKeyFor(randomUUIDv7(), number, base.filename),
      })
      .returning();
    return version;
  });
}

/**
 * Makes one of a document's versions live once its bytes are in the bucket.
 *
 * @param db - The database.
 * @param base - The document as it was read.
 * @param versionId - The version.
 * @returns The document serving it, or null when either was deleted, or the document moved or given another live version.
 */
export function makeVersionLive(db: DB, base: Document, versionId: string): Promise<Document | null> {
  return db.transaction(async (tx) => {
    const isUnchanged = await lockUnchanged(tx, base);
    if (!isUnchanged) {
      return null;
    }
    // Read again: a re-key may have given the version another key. Locked, so it cannot be dropped before it is live.
    const [version] = await tx
      .select()
      .from(documentVersions)
      .where(and(eq(documentVersions.id, versionId), eq(documentVersions.documentId, base.id)))
      .for('update');
    if (version === undefined) {
      return null;
    }
    const { objectKey, size, sha256, contentType } = version;
    const [live] = await tx
      .update(documents)
      .set({ liveVersionId: versionId, objectKey, size, sha256, contentType })
      .where(eq(documents.id, base.id))
      .returning();
    return live;
  });
}

/**
 * Forgets a claimed version that never went live.
 *
 * @param db - The database.
 * @param versionId - The version. A live one is refused by its document's foreign key.
 * @returns The key it was at, which a re-key may have changed since it was claimed. Null when it was gone already.
 */
export async function dropVersion(db: DB, versionId: string): Promise<string | null> {
  const [dropped] = await db
    .delete(documentVersions)
    .where(eq(documentVersions.id, versionId))
    .returning({ objectKey: documentVersions.objectKey });
  return dropped?.objectKey ?? null;
}

/**
 * Deletes a document's row, and its versions with it, once the objects of all of them are deleted.
 *
 * @param db - The database.
 * @param documentId - The document, already checked to be the caller's.
 * @param deletedKeys - The keys whose objects are deleted.
 * @returns Whether the document is gone. False, with nothing changed, while a version is at any other key.
 */
export function deleteEmptiedDocument(db: DB, documentId: string, deletedKeys: ReadonlySet<string>): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Locked, so no version can be added or go live before the row is gone.
    await tx.select({ id: documents.id }).from(documents).where(eq(documents.id, documentId)).for('update');
    const versions = await tx
      .select({ objectKey: documentVersions.objectKey })
      .from(documentVersions)
      .where(eq(documentVersions.documentId, documentId));
    const isEmptied = versions.every(({ objectKey }) => deletedKeys.has(objectKey));
    if (isEmptied) {
      await tx.delete(documents).where(eq(documents.id, documentId));
    }
    return isEmptied;
  });
}
