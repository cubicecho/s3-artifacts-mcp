import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import { apikeys, buckets } from '@cubicecho/s3-artifacts-mcp-db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { BUCKET_NOT_FOUND } from '../buckets/resolvers.ts';
import { API_KEY_DEFAULTS } from '../core/defaults.ts';
import { badInput, notFound } from '../core/errors.ts';
import { distinctIds } from '../core/validation.ts';

// Which buckets an API key reaches, kept in the key's own `permissions`, so it is written in the insert that makes
// the key. It is read from the column, never from better-auth's parsed copy: that answers null both for a key with
// no limit and for a limit it cannot parse, and the second must reach nothing.

/** Every bucket of the key's owner, for a key with no limit. */
export const ALL_BUCKETS = null;

/** The ids of the buckets a key reaches, or `ALL_BUCKETS`. An empty list reaches none. */
export type BucketLimit = readonly string[] | typeof ALL_BUCKETS;

/** A key's `permissions` as better-auth stores them: the ids it reaches, under one resource. */
const permissionsSchema = z.strictObject({ bucket: z.array(z.uuid()) });

/** A limit in the shape better-auth's `permissions` takes. */
export type BucketPermissions = z.infer<typeof permissionsSchema>;

/**
 * Reads a stored limit.
 *
 * @param stored - The key's `permissions` column.
 * @returns The limit. Anything stored that is not one reaches no bucket.
 */
export function parseBucketLimit(stored: string | null): BucketLimit {
  if (stored === null) {
    return ALL_BUCKETS;
  }
  try {
    const parsed = permissionsSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data.bucket : [];
  } catch {
    return [];
  }
}

/**
 * Whether a limit lets a key reach a bucket.
 *
 * @param limit - The key's limit.
 * @param bucketId - The bucket.
 * @returns true for a key with no limit, or one that names the bucket.
 */
export function reachesBucket(limit: BucketLimit, bucketId: string): boolean {
  return limit === ALL_BUCKETS || limit.includes(bucketId);
}

/**
 * The limit of one key.
 *
 * @param db - The database.
 * @param keyId - The key's id, already verified.
 * @returns Its limit. A key deleted since it was verified reaches no bucket.
 */
export async function bucketLimitOf(db: DB, keyId: string): Promise<BucketLimit> {
  const [row] = await db.select({ permissions: apikeys.permissions }).from(apikeys).where(eq(apikeys.id, keyId));
  return row === undefined ? [] : parseBucketLimit(row.permissions);
}

/**
 * Checks the buckets a new key is limited to.
 *
 * @param db - The database.
 * @param userId - The owner.
 * @param ids - The bucket ids as sent.
 * @returns The ids, each once.
 * @throws BAD_USER_INPUT for none or too many; NOT_FOUND when any is malformed, missing or not the owner's.
 */
export async function ownBucketIds(db: DB, userId: string, ids: readonly unknown[]): Promise<string[]> {
  const distinct = distinctIds(ids);
  if (distinct === null) {
    throw notFound(BUCKET_NOT_FOUND);
  }
  if (distinct.length === 0) {
    throw badInput('Choose at least one bucket, or leave the key unlimited.');
  }
  const isTooMany = distinct.length > API_KEY_DEFAULTS.maxBuckets;
  if (isTooMany) {
    throw badInput(`Limit a key to at most ${API_KEY_DEFAULTS.maxBuckets} buckets.`);
  }
  const found = await db
    .select({ id: buckets.id })
    .from(buckets)
    .where(and(eq(buckets.userId, userId), inArray(buckets.id, distinct)));
  const isAnyMissing = found.length !== distinct.length;
  if (isAnyMissing) {
    throw notFound(BUCKET_NOT_FOUND);
  }
  return distinct;
}
