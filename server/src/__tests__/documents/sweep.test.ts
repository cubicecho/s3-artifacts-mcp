import {
  appSettings,
  DocumentStatus,
  documents,
  documentVersions,
  type NewDocument,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UPLOAD_DEFAULTS } from '../../core/defaults.ts';
import { MS_PER_SECOND, SECONDS_PER_MINUTE } from '../../core/wire.ts';
import { startSweeper, sweepPendingUploads } from '../../documents/sweep.ts';
import {
  closeTestDb,
  createTestDb,
  createTestSecrets,
  createTestStorageDeps,
  createUser,
  insertBucket,
  insertDocument,
  insertLiveVersion,
  resetTestDb,
  type TestDb,
  type TestStorageDeps,
} from '../helpers.ts';

const NOW = new Date('2026-11-19T12:00:00Z');
const { pendingTtlMinutes, sweepIntervalMinutes } = UPLOAD_DEFAULTS;

/**
 * A time some minutes before `NOW`.
 *
 * @param minutes - How long before.
 * @returns The time.
 */
function minutesAgo(minutes: number): Date {
  return new Date(NOW.getTime() - minutes * SECONDS_PER_MINUTE * MS_PER_SECOND);
}

describe('the sweeper', () => {
  let db: TestDb;
  let deps: TestStorageDeps;
  let owner: string;
  let bucketId: string;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(() => closeTestDb(db));

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  beforeEach(async () => {
    await resetTestDb(db);
    deps = createTestStorageDeps(db);
    owner = await createUser(db, 'owner@example.com');
    bucketId = await insertBucket(db, deps.secrets, owner);
  });

  /**
   * Inserts a document last changed some minutes ago.
   *
   * @param minutes - How long ago.
   * @param [overrides] - Columns to change.
   * @returns Its id and key.
   */
  function documentFrom(minutes: number, overrides: Partial<NewDocument> = {}) {
    return insertDocument(db, {
      userId: owner,
      bucketId,
      size: 1,
      status: DocumentStatus.PendingUpload,
      createdAt: minutesAgo(minutes),
      updatedAt: minutesAgo(minutes),
      ...overrides,
    });
  }

  const remainingIds = async (): Promise<string[]> =>
    (await db.select({ id: documents.id }).from(documents)).map((row) => row.id).sort();

  it('drops pending rows past the time limit, and any object at their key', async () => {
    const stale = await documentFrom(pendingTtlMinutes + 1);
    const fresh = await documentFrom(pendingTtlMinutes - 1);
    const old = await documentFrom(pendingTtlMinutes * 10, { status: DocumentStatus.Ready });
    const bucket = deps.backend.bucket('artifacts');
    bucket.objects.set(stale.objectKey, { body: Buffer.from('x'), contentType: 'text/plain' });

    expect(await sweepPendingUploads({ db, storage: deps.storage }, {}, NOW)).toBe(1);
    expect(await remainingIds()).toEqual([fresh.id, old.id].sort());
    expect(await db.select().from(documentVersions)).toHaveLength(2);
    expect(bucket.objects.has(stale.objectKey)).toBe(false);
  });

  it('counts from the last change, which the upload route bumps when it starts', async () => {
    const started = await documentFrom(pendingTtlMinutes * 2, { updatedAt: minutesAgo(1) });
    expect(await sweepPendingUploads({ db, storage: deps.storage }, {}, NOW)).toBe(0);
    expect(await remainingIds()).toEqual([started.id]);
  });

  it('takes a shorter limit as an override', async () => {
    await documentFrom(2);
    expect(await sweepPendingUploads({ db, storage: deps.storage }, { pendingTtlMinutes: 1 }, NOW)).toBe(1);
  });

  it('drops the row even when the bucket cannot be opened', async () => {
    const rotated = await insertBucket(db, createTestSecrets('another-secret-0123456789abcdef0123'), owner);
    await documentFrom(pendingTtlMinutes + 1, { bucketId: rotated });
    expect(await sweepPendingUploads({ db, storage: deps.storage }, {}, NOW)).toBe(1);
    expect(await remainingIds()).toEqual([]);
  });

  it.each([
    ['drops uploads and prunes versions on its timer', false, [0, 1]],
    ['prunes versions even when the unfinished uploads cannot be read', true, [1, 1]],
  ])('%s', async (_case, isFirstJobBroken, [pendingLeft, versionsLeft]) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const pending = await documentFrom(0, { updatedAt: new Date(0) });
    const document = await documentFrom(0, { status: DocumentStatus.Ready, createdAt: new Date(0) });
    await insertLiveVersion(db, document);
    await db.update(appSettings).set({ keepVersions: 1 });
    if (isFirstJobBroken) {
      vi.spyOn(db, 'select').mockImplementationOnce(() => {
        throw new Error('the database went away');
      });
    }
    const versionsOf = async (id: string) =>
      (await db.select().from(documentVersions).where(eq(documentVersions.documentId, id))).length;

    const sweeper = startSweeper({ db, storage: deps.storage });
    vi.advanceTimersByTime(sweepIntervalMinutes * SECONDS_PER_MINUTE * MS_PER_SECOND);
    await expect.poll(() => versionsOf(document.id)).toBe(versionsLeft);
    expect(await versionsOf(pending.id)).toBe(pendingLeft);
    sweeper.stop();
  });
});
