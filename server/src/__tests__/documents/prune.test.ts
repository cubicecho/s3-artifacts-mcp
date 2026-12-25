import {
  appSettings,
  type Document,
  type DocumentVersion,
  documents,
  documentVersions,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { VERSION_DEFAULTS } from '../../core/defaults.ts';
import { MS_PER_MINUTE } from '../../core/wire.ts';
import { pruneVersions } from '../../documents/prune.ts';
import { claimVersion, listVersions, makeVersionLive, switchVersionKey } from '../../documents/versions.ts';
import {
  closeTestDb,
  createClient,
  createTestDb,
  createTestSecrets,
  createTestStorageDeps,
  createUser,
  expectLiveVersionCopied,
  insertBucket,
  insertDocument,
  insertLiveVersion,
  resetTestDb,
  type TestDb,
  type TestStorageDeps,
} from '../helpers.ts';

const NOW = new Date('2026-11-19T12:00:00Z');
const { pruneMinAgeMinutes } = VERSION_DEFAULTS;
/** Old enough to be pruned. */
const OLD = new Date(NOW.getTime() - (pruneMinAgeMinutes + 1) * MS_PER_MINUTE);
/** Young enough to be an update still running. */
const YOUNG = new Date(NOW.getTime() - (pruneMinAgeMinutes - 1) * MS_PER_MINUTE);

describe('pruneVersions', () => {
  let db: TestDb;
  let deps: TestStorageDeps;
  let owner: string;
  let bucketId: string;

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(() => closeTestDb(db));

  beforeEach(async () => {
    await resetTestDb(db);
    deps = createTestStorageDeps(db);
    owner = await createUser(db, 'owner@example.com');
    bucketId = await insertBucket(db, deps.secrets, owner);
  });

  /** Sets how many versions a user keeps. */
  async function keep(keepVersions: number, userId = owner): Promise<void> {
    await db.update(appSettings).set({ keepVersions }).where(eq(appSettings.userId, userId));
  }

  /** Puts a file at a key of a pretend bucket. */
  function store(objectKey: string, bucket = 'artifacts'): void {
    deps.backend.bucket(bucket).objects.set(objectKey, { body: Buffer.from('bytes'), contentType: 'text/plain' });
  }

  /** Makes a document with one version for each time given, the last one live, and their files. */
  async function documentWith(createdAts: Date[], place = { userId: owner, bucketId, bucket: 'artifacts' }) {
    const { userId, bucketId: placeId, bucket } = place;
    const [first, ...later] = createdAts;
    const document = await insertDocument(db, { userId, bucketId: placeId, createdAt: first });
    for (const createdAt of later) {
      await insertLiveVersion(db, document, { createdAt });
    }
    const versions = await listVersions(db, document.id);
    for (const { objectKey } of versions) {
      store(objectKey, bucket);
    }
    return { id: document.id, versions };
  }

  /** Points a document at one of its versions, as a rollback would. */
  async function serve({ id, documentId, objectKey, size, sha256, contentType }: DocumentVersion): Promise<void> {
    await db
      .update(documents)
      .set({ liveVersionId: id, objectKey, size, sha256, contentType })
      .where(eq(documents.id, documentId));
  }

  const prune = () => pruneVersions({ db, storage: deps.storage }, {}, NOW);
  const numbersOf = async (id: string) => (await listVersions(db, id)).map(({ number }) => number);
  const storedKeys = (bucket = 'artifacts') => [...deps.backend.bucket(bucket).objects.keys()].sort();
  const keysOf = (versions: DocumentVersion[]) => versions.map(({ objectKey }) => objectKey).sort();
  const read = async (id: string): Promise<Document> => {
    const [document] = await db.select().from(documents).where(eq(documents.id, id));
    return document;
  };

  it('deletes nothing while every version is kept', async () => {
    const { id, versions } = await documentWith([OLD, OLD, OLD]);

    expect(await prune()).toBe(0);
    expect(await numbersOf(id)).toEqual([1, 2, 3]);
    expect(storedKeys()).toEqual(keysOf(versions));
  });

  it('keeps the newest versions up to the limit, and deletes the files of the rest', async () => {
    await keep(2);
    const { id, versions } = await documentWith([OLD, OLD, OLD, OLD]);
    const short = await documentWith([OLD, OLD]);

    expect(await prune()).toBe(2);
    expect(await numbersOf(id)).toEqual([3, 4]);
    expect(await numbersOf(short.id)).toEqual([1, 2]);
    expect(storedKeys()).toEqual(keysOf([...versions.slice(2), ...short.versions]));
    await expectLiveVersionCopied(db, id);
  });

  it('keeps the live version when it is older than the newest ones', async () => {
    await keep(2);
    const { id, versions } = await documentWith([OLD, OLD, OLD, OLD]);
    await serve(versions[0]);

    expect(await prune()).toBe(1);
    expect(await numbersOf(id)).toEqual([1, 3, 4]);
    expect(storedKeys()).toContain(versions[0].objectKey);
  });

  it('keeps as many as each owner asked for', async () => {
    const other = await createUser(db, 'other@example.com');
    const otherBucket = await insertBucket(db, deps.secrets, other, { bucket: 'others' });
    await keep(1);
    await keep(2, other);
    const mine = await documentWith([OLD, OLD, OLD]);
    const theirs = await documentWith([OLD, OLD, OLD], { userId: other, bucketId: otherBucket, bucket: 'others' });

    expect(await prune()).toBe(3);
    expect(await numbersOf(mine.id)).toEqual([3]);
    expect(await numbersOf(theirs.id)).toEqual([2, 3]);
  });

  it('leaves a version alone until it is old enough', async () => {
    await keep(1);
    const { id } = await documentWith([YOUNG, YOUNG]);

    expect(await prune()).toBe(0);
    expect(await numbersOf(id)).toEqual([1, 2]);
  });

  it('does not count an update that may yet fail towards the limit', async () => {
    await keep(2);
    const { id } = await documentWith([OLD, OLD]);
    const contents = { size: 5, sha256: null, contentType: 'text/plain', label: null, createdBy: 'mcp' } as const;
    const claimed = await claimVersion(db, await read(id), contents);
    await db
      .update(documentVersions)
      .set({ createdAt: YOUNG })
      .where(eq(documentVersions.id, claimed?.id ?? ''));

    expect(await prune()).toBe(0);
    expect(await numbersOf(id)).toEqual([1, 2, 3]);
  });

  describe('when the bucket refuses the delete', () => {
    let id: string;
    let versions: DocumentVersion[];

    beforeEach(async () => {
      await keep(1);
      ({ id, versions } = await documentWith([OLD, OLD]));
      deps.backend.bucket('artifacts').failures.delete = 'AccessDenied';
      expect(await prune()).toBe(0);
    });

    it('keeps the version until a later sweep deletes it', async () => {
      expect(await numbersOf(id)).toEqual([1, 2]);

      deps.backend.bucket('artifacts').failures.delete = undefined;
      expect(await prune()).toBe(1);
      expect(await numbersOf(id)).toEqual([2]);
      expect(storedKeys()).toEqual([versions[1].objectKey]);
    });

    it('never lets the version go live', async () => {
      expect(await makeVersionLive(db, await read(id), versions[0].id)).toBeNull();
      expect((await read(id)).liveVersionId).toBe(versions[1].id);
    });

    it('hides the version from its owner', async () => {
      const client = createClient(db, owner);
      const query = '{ documentVersions { id } documents { versions { id } } }';

      expect(await client.expectOk(query)).toEqual({
        documentVersions: [{ id: versions[1].id }],
        documents: [{ versions: [{ id: versions[1].id }] }],
      });
    });

    it('never says that the version is going', async () => {
      const client = createClient(db, owner);

      const { message } = await client.expectError('{ documentVersions { prunedAt } }');

      expect(message).toMatch(/Cannot query field "prunedAt"/);
    });

    it('still deletes it once every version is kept again', async () => {
      await keep(0);
      deps.backend.bucket('artifacts').failures.delete = undefined;

      expect(await prune()).toBe(1);
      expect(await numbersOf(id)).toEqual([2]);
    });
  });

  it('prunes the other buckets when one cannot be opened', async () => {
    await keep(1);
    const rotated = await insertBucket(db, createTestSecrets('another-secret-0123456789abcdef0123'), owner);
    const stuck = await documentWith([OLD, OLD], { userId: owner, bucketId: rotated, bucket: 'artifacts' });
    const fine = await documentWith([OLD, OLD]);

    expect(await prune()).toBe(1);
    expect(await numbersOf(stuck.id)).toEqual([1, 2]);
    expect(await numbersOf(fine.id)).toEqual([2]);
  });

  it('leaves a version re-keyed while its file was deleted to the next sweep', async () => {
    await keep(1);
    const { id, versions } = await documentWith([OLD, OLD]);
    const bucket = deps.backend.bucket('artifacts');
    const remove = bucket.delete;
    bucket.delete = async (keys) => {
      bucket.delete = remove;
      store('moved.txt');
      await switchVersionKey(db, versions[0], 'moved.txt');
      await remove(keys);
    };

    expect(await prune()).toBe(0);
    expect(storedKeys()).toEqual(['moved.txt', versions[1].objectKey].sort());

    expect(await prune()).toBe(1);
    expect(await numbersOf(id)).toEqual([2]);
    expect(storedKeys()).toEqual([versions[1].objectKey]);
  });

  it('revokes the links to a version once it is deleted, and not before', async () => {
    const client = createClient(db, owner, { storage: deps.storage, secrets: deps.secrets });
    const document = await insertDocument(db, { userId: owner, bucketId, createdAt: OLD });
    store(document.objectKey);
    await client.expectOk('mutation ($id: UUID!) { createShareLink(documentId: $id) { id } }', { id: document.id });
    await insertLiveVersion(db, document, { createdAt: OLD });
    await keep(1);
    const states = async () => (await client.expectOk('{ shareLinks { state } }')).shareLinks;

    deps.backend.bucket('artifacts').failures.delete = 'AccessDenied';
    await prune();
    expect(await states()).toEqual([{ state: 'active' }]);

    deps.backend.bucket('artifacts').failures.delete = undefined;
    await prune();
    expect(await states()).toEqual([{ state: 'revoked' }]);
  });

  it('lets a document move once it is down to one version', async () => {
    await keep(1);
    const target = await insertBucket(db, deps.secrets, owner, { bucket: 'archive' });
    const { id } = await documentWith([OLD, OLD]);
    const client = createClient(db, owner, deps);
    const move = 'mutation ($id: UUID!, $to: UUID!) { moveDocument(id: $id, bucketId: $to) { id } }';
    deps.backend.bucket('artifacts').failures.delete = 'AccessDenied';
    await prune();
    expect((await client.expectError(move, { id, to: target })).message).toMatch(/more than one version/);

    deps.backend.bucket('artifacts').failures.delete = undefined;
    await prune();
    await client.expectOk(move, { id, to: target });
    await expect.poll(async () => (await read(id)).bucketId).toBe(target);
  });
});
