import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import {
  appSettings,
  type Document,
  DocumentStatus,
  type DocumentVersion,
  documents,
  documentVersions,
  KEEP_EVERY_VERSION,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Context } from '../core/context.ts';
import { VERSION_DEFAULTS, type VersionSettings } from '../core/defaults.ts';
import { errorMessage } from '../core/errors.ts';
import { MS_PER_MINUTE } from '../core/wire.ts';

// Deletes the versions past what their owner keeps, in two steps:
//
// - Each version to go is stamped with `pruned_at`, under its document's row lock. From then on it can't go live and
//   the API doesn't show it.
// - Then every stamped version loses its object, and after that its row. The row holds the key until the object is
//   gone, so a version whose bucket refuses the delete is tried again by the next sweep.

/** A stamped version, and the bucket its object is in. */
type StampedVersion = Pick<DocumentVersion, 'id' | 'documentId' | 'objectKey'> & Pick<Document, 'bucketId'>;

/**
 * Selects the versions past what their owner keeps, as a subquery.
 *
 * @param db - The database, or the transaction to read in.
 * @param cutoff - Versions made since are left out, unless they are live.
 * @returns The subquery: each version's `id` and `documentId`.
 *
 * @remarks
 * The newest up to the limit stay, and so does the live version when it is older than those. A version left out for
 * its age doesn't count, since its update may yet fail. Nor does one already stamped.
 */
function versionsPastLimit(db: Pick<DB, 'select'>, cutoff: Date) {
  const isLive = eq(documentVersions.id, documents.liveVersionId);
  const ranked = db
    .select({
      id: documentVersions.id,
      documentId: documentVersions.documentId,
      liveVersionId: documents.liveVersionId,
      keepVersions: appSettings.keepVersions,
      rank: sql<number>`row_number() over (
        partition by ${documentVersions.documentId} order by ${documentVersions.number} desc
      )`.as('rank'),
    })
    .from(documentVersions)
    .innerJoin(documents, eq(documents.id, documentVersions.documentId))
    .innerJoin(appSettings, eq(appSettings.userId, documentVersions.userId))
    .where(
      and(
        gt(appSettings.keepVersions, KEEP_EVERY_VERSION),
        eq(documents.status, DocumentStatus.Ready),
        isNull(documentVersions.prunedAt),
        or(isLive, lt(documentVersions.createdAt, cutoff)),
      ),
    )
    .as('ranked');
  return db
    .select({ id: ranked.id, documentId: ranked.documentId })
    .from(ranked)
    .where(and(gt(ranked.rank, ranked.keepVersions), ne(ranked.id, ranked.liveVersionId)))
    .as('past_limit');
}

/**
 * Stamps the versions of one document that are past its owner's limit.
 *
 * @param db - The database.
 * @param documentId - The document.
 * @param cutoff - Versions made since are left alone.
 * @param now - The time to stamp them with.
 */
async function stampVersions(db: DB, documentId: string, cutoff: Date, now: Date): Promise<void> {
  await db.transaction(async (tx) => {
    // Locked, so which version is live cannot change before the stamps are in. What is past the limit is read after.
    await tx.select({ id: documents.id }).from(documents).where(eq(documents.id, documentId)).for('update');
    const pastLimit = versionsPastLimit(tx, cutoff);
    const going = tx.select({ id: pastLimit.id }).from(pastLimit).where(eq(pastLimit.documentId, documentId));
    await tx.update(documentVersions).set({ prunedAt: now }).where(inArray(documentVersions.id, going));
  });
}

/**
 * Deletes a stamped version's object, then its row.
 *
 * @param deps - The database and the storage registry.
 * @param version - The version as it was read.
 * @returns Whether the row is gone. False when a re-key moved the object meanwhile.
 */
async function deleteStamped(
  { db, storage }: Pick<Context, 'db' | 'storage'>,
  { id, bucketId, objectKey }: StampedVersion,
): Promise<boolean> {
  const bucket = await storage.get(bucketId);
  await bucket.delete([objectKey]);
  const deleted = await db
    .delete(documentVersions)
    .where(and(eq(documentVersions.id, id), eq(documentVersions.objectKey, objectKey)))
    .returning({ id: documentVersions.id });
  return deleted.length > 0;
}

/**
 * Deletes the versions past what each owner keeps per document, with their objects.
 *
 * @param deps - The database and the storage registry.
 * @param [overrides] - Settings that differ from `VERSION_DEFAULTS`. Only `pruneMinAgeMinutes` is read.
 * @param [now] - The time to measure age from.
 * @returns How many versions were deleted.
 *
 * @remarks
 * A document or version that fails is logged and passed over, and the next call tries it again.
 */
export async function pruneVersions(
  deps: Pick<Context, 'db' | 'storage'>,
  overrides: Partial<VersionSettings> = {},
  now: Date = new Date(),
): Promise<number> {
  const { db } = deps;
  const { pruneMinAgeMinutes } = { ...VERSION_DEFAULTS, ...overrides };
  const cutoff = new Date(now.getTime() - pruneMinAgeMinutes * MS_PER_MINUTE);

  const pastLimit = versionsPastLimit(db, cutoff);
  const overLimit = await db.selectDistinct({ documentId: pastLimit.documentId }).from(pastLimit);
  for (const { documentId } of overLimit) {
    try {
      await stampVersions(db, documentId, cutoff, now);
    } catch (error) {
      console.error(`[sweeper] could not choose the old versions of ${documentId}: ${errorMessage(error)}`);
    }
  }

  const stamped = await db
    .select({
      id: documentVersions.id,
      documentId: documentVersions.documentId,
      objectKey: documentVersions.objectKey,
      bucketId: documents.bucketId,
    })
    .from(documentVersions)
    .innerJoin(documents, eq(documents.id, documentVersions.documentId))
    .where(isNotNull(documentVersions.prunedAt))
    .orderBy(asc(documentVersions.prunedAt), asc(documentVersions.id));
  let pruned = 0;
  // One at a time: a bucket is asked for one delete at once, however many versions are going.
  for (const version of stamped) {
    try {
      const isPruned = await deleteStamped(deps, version);
      if (isPruned) {
        pruned += 1;
      }
    } catch (error) {
      console.warn(`[sweeper] could not delete an old version of ${version.documentId}: ${errorMessage(error)}`);
    }
  }
  return pruned;
}
