import {
  buckets,
  type Document,
  DocumentMoveState,
  DocumentStatus,
  type DocumentVersion,
  documentMoves,
  documents,
  documentVersions,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOCUMENT_DEFAULTS } from '../../core/defaults.ts';
import { ErrorCode } from '../../core/errors.ts';
import { dropVersion, makeVersionLive } from '../../documents/versions.ts';
import { createStorageRegistry, type StorageRegistry } from '../../storage/registry.ts';
import {
  type ClientOptions,
  closeTestDb,
  createClient,
  createTestDb,
  createTestSecrets,
  createUser,
  expectLiveVersionCopied,
  insertBucket,
  insertDocument,
  insertLiveVersion,
  resetTestDb,
  type TestDb,
} from '../helpers.ts';
import { createMemoryBackend, type MemoryBackend, type MemoryStorage } from '../memory-storage.ts';

// The owner's changes to a document's versions, against in-memory storage: which one is live, and what each is called.

const SET_LIVE =
  'mutation ($id: UUID!) { setLiveVersion(id: $id) { id objectKey size contentType liveVersion { id number } } }';
const LABEL = 'mutation ($id: UUID!, $label: String) { labelVersion(id: $id, label: $label) { id number label } }';
const SHARE = 'mutation ($id: UUID!) { createShareLink(documentId: $id) { id } }';
const LINK_STATES = '{ shareLinks { state } }';
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
const { versionLabelMaxLength } = DOCUMENT_DEFAULTS;
const FIRST_TEXT = 'the first draft';
const SECOND_TEXT = '<h1>The second draft</h1>';

describe("a document's versions", () => {
  let db: TestDb;
  let owner: string;
  let stranger: string;
  let bucketId: string;
  let backend: MemoryBackend;
  let bucket: MemoryStorage;
  let storage: StorageRegistry;
  let first: DocumentVersion;
  let second: DocumentVersion;
  const secrets = createTestSecrets();

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(() => closeTestDb(db));

  /** A ready text document whose version 2, a web page, is live. Both files are in the bucket. */
  beforeEach(async () => {
    await resetTestDb(db);
    owner = await createUser(db, 'owner@example.com');
    stranger = await createUser(db, 'stranger@example.com');
    bucketId = await insertBucket(db, secrets, owner);
    backend = createMemoryBackend();
    bucket = backend.bucket('artifacts');
    storage = createStorageRegistry({ db, secrets, factory: backend.factory });
    const document = await insertDocument(db, { userId: owner, bucketId, size: FIRST_TEXT.length });
    await insertLiveVersion(db, document, { size: SECOND_TEXT.length, contentType: 'text/html' });
    [first, second] = await expectLiveVersionCopied(db, document.id);
    bucket.objects.set(first.objectKey, { body: Buffer.from(FIRST_TEXT), contentType: 'text/plain' });
    bucket.objects.set(second.objectKey, { body: Buffer.from(SECOND_TEXT), contentType: 'text/html' });
  });

  const options = (): ClientOptions => ({ backend, secrets, storage });
  const client = () => createClient(db, owner, options());

  /** The document's versions as they are now, oldest first. */
  function versions(): Promise<DocumentVersion[]> {
    return db
      .select()
      .from(documentVersions)
      .where(eq(documentVersions.documentId, first.documentId))
      .orderBy(documentVersions.number);
  }

  /** The document's row as it is now. */
  async function reread(): Promise<Document> {
    const [row] = await db.select().from(documents).where(eq(documents.id, first.documentId));
    return row;
  }

  describe('setLiveVersion', () => {
    it('serves the earlier version, and adds or deletes nothing', async () => {
      const keysBefore = [...bucket.objects.keys()];

      const { setLiveVersion } = await client().expectOk(SET_LIVE, { id: first.id });

      expect(setLiveVersion).toEqual({
        id: first.documentId,
        objectKey: first.objectKey,
        size: FIRST_TEXT.length,
        contentType: 'text/plain',
        liveVersion: { id: first.id, number: 1 },
      });
      expect(await expectLiveVersionCopied(db, first.documentId)).toEqual([first, second]);
      expect([...bucket.objects.keys()]).toEqual(keysBefore);
    });

    it('goes forward again to the newer one', async () => {
      await client().expectOk(SET_LIVE, { id: first.id });

      await client().expectOk(SET_LIVE, { id: second.id });

      expect(await reread()).toMatchObject({ liveVersionId: second.id, objectKey: second.objectKey });
    });

    it('changes nothing for the live version, without asking the bucket', async () => {
      const before = await reread();
      bucket.failures.head = 'AccessDenied';

      await client().expectOk(SET_LIVE, { id: second.id });

      expect(await reread()).toEqual(before);
    });

    it('leaves the state of every share link as it was', async () => {
      await client().expectOk(SHARE, { id: first.documentId });

      await client().expectOk(SET_LIVE, { id: first.id });

      expect(await client().expectOk(LINK_STATES)).toEqual({ shareLinks: [{ state: 'active' }] });
    });

    it('answers NOT_FOUND for a missing version', async () => {
      expect((await client().expectError(SET_LIVE, { id: MISSING_ID })).code).toBe(ErrorCode.NotFound);
    });

    it('refuses an id that is not a UUID, and changes nothing', async () => {
      const before = await reread();

      await client().expectError(SET_LIVE, { id: 'not-a-uuid' });

      expect(await reread()).toEqual(before);
    });

    it('answers NOT_FOUND for someone else’s version, and changes nothing', async () => {
      const before = await reread();

      const refusal = await createClient(db, stranger, options()).expectError(SET_LIVE, { id: first.id });

      expect(refusal.code).toBe(ErrorCode.NotFound);
      expect(await reread()).toEqual(before);
    });

    it('refuses a document still uploading', async () => {
      const pending = await insertDocument(db, { userId: owner, bucketId, status: DocumentStatus.PendingUpload });
      const [version] = await db.select().from(documentVersions).where(eq(documentVersions.documentId, pending.id));

      const refusal = await client().expectError(SET_LIVE, { id: version.id });

      expect(refusal.code).toBe(ErrorCode.Conflict);
    });

    it.each([
      { state: DocumentMoveState.Copying, code: ErrorCode.Conflict },
      { state: DocumentMoveState.Deleting, code: ErrorCode.Conflict },
      { state: DocumentMoveState.Cleaning, code: ErrorCode.Conflict },
      { state: DocumentMoveState.Failed, code: undefined },
    ])('answers $code while a move of the document is $state', async ({ state, code }) => {
      const toBucketId = await insertBucket(db, secrets, owner, { bucket: 'other' });
      await db.insert(documentMoves).values({
        userId: owner,
        documentId: first.documentId,
        fromBucketId: bucketId,
        toBucketId,
        fromKey: second.objectKey,
        toKey: 'elsewhere',
        state,
      });

      const { errors } = await client().run(SET_LIVE, { id: first.id });

      expect(errors?.[0]?.extensions?.code).toBe(code);
    });

    it('refuses a version whose file is not in the bucket', async () => {
      const before = await reread();
      bucket.objects.delete(first.objectKey);

      const refusal = await client().expectError(SET_LIVE, { id: first.id });

      expect(refusal.code).toBe(ErrorCode.Conflict);
      expect(refusal.message).toContain('version 1');
      expect(await reread()).toEqual(before);
    });

    it('answers STORAGE_ERROR when the bucket cannot be checked, and changes nothing', async () => {
      const before = await reread();
      bucket.failures.head = 'AccessDenied';
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

      const refusal = await client().expectError(SET_LIVE, { id: first.id });
      logged.mockRestore();

      expect(refusal.code).toBe(ErrorCode.StorageError);
      expect(refusal.message).toContain('AccessDenied');
      expect(await reread()).toEqual(before);
    });

    it('refuses when another version goes live while the bucket is asked', async () => {
      const { head } = bucket;
      bucket.head = async (key) => {
        await insertLiveVersion(db, await reread());
        return head(key);
      };

      const refusal = await client().expectError(SET_LIVE, { id: first.id });

      expect(refusal.code).toBe(ErrorCode.Conflict);
      expect((await reread()).liveVersionId).not.toBe(first.id);
    });

    it('answers BAD_USER_INPUT when the bucket’s secret no longer decrypts', async () => {
      await db.update(buckets).set({ secretAccessKeyEnc: 'unreadable' }).where(eq(buckets.id, bucketId));

      const refusal = await client().expectError(SET_LIVE, { id: first.id });

      expect(refusal.code).toBe(ErrorCode.BadUserInput);
    });
  });

  describe('labelVersion', () => {
    it.each([
      { sent: '  Before the rewrite ', label: 'Before the rewrite' },
      { sent: 'x'.repeat(versionLabelMaxLength), label: 'x'.repeat(versionLabelMaxLength) },
      { sent: '   ', label: null },
      { sent: null, label: null },
    ])('sets "$sent" as $label', async ({ sent, label }) => {
      await db.update(documentVersions).set({ label: 'An old label' }).where(eq(documentVersions.id, first.id));

      const { labelVersion } = await client().expectOk(LABEL, { id: first.id, label: sent });

      expect(labelVersion).toEqual({ id: first.id, number: 1, label });
      expect(await versions()).toEqual([{ ...first, label }, second]);
    });

    it('refuses a label that is too long', async () => {
      const refusal = await client().expectError(LABEL, {
        id: first.id,
        label: 'x'.repeat(versionLabelMaxLength + 1),
      });

      expect(refusal.code).toBe(ErrorCode.BadUserInput);
      expect(await versions()).toEqual([first, second]);
    });

    it('answers NOT_FOUND for a stranger’s version, and labels nothing', async () => {
      const refusal = await createClient(db, stranger, options()).expectError(LABEL, { id: first.id, label: 'Mine' });

      expect(refusal.code).toBe(ErrorCode.NotFound);
      expect(await versions()).toEqual([first, second]);
    });
  });

  describe('makeVersionLive', () => {
    it('answers null for a version dropped since, and for one of another document', async () => {
      const base = await reread();
      const other = await insertDocument(db, { userId: owner, bucketId });
      await dropVersion(db, first.id);

      expect(await makeVersionLive(db, base, first.id)).toBeNull();
      expect(await makeVersionLive(db, base, other.liveVersionId ?? '')).toBeNull();
      expect(await reread()).toEqual(base);
    });
  });
});
