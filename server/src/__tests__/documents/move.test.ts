import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  buckets,
  DocumentMoveState,
  DocumentStatus,
  documentMoves,
  documents,
  documentVersions,
  type NewDocument,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ErrorCode } from '../../core/errors.ts';
import { createDocumentMover, type DocumentMover } from '../../documents/mover.ts';
import { createStorageRegistry, type StorageRegistry } from '../../storage/registry.ts';
import {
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

// Moving a document to another bucket: the bytes, the row and the old object, and that every way it can stop part
// way leaves one readable document and no object the app made.

const BODY = Buffer.from('the quick brown fox');
const SHA256 = createHash('sha256').update(BODY).digest('hex');
const OLD_KEY = 'old-report.pdf';
const MISSING_ID = '00000000-0000-4000-8000-000000000000';

const MOVE = `mutation ($id: UUID!, $bucketId: UUID!) {
  moveDocument(id: $id, bucketId: $bucketId) { id bucketId move { state bytesCopied error toBucket { id } } }
}`;
const REKEY = 'mutation ($id: UUID!) { rekeyDocument(id: $id) { id } }';
const REMOVE = 'mutation ($id: UUID!) { deleteDocument(id: $id) }';
const DISMISS = 'mutation ($id: UUID!) { dismissDocumentMove(id: $id) { id move { state } } }';
const REMOVE_BUCKET = 'mutation ($id: UUID!) { deleteBucket(id: $id, forgetDocuments: true) }';
const SCAN = 'mutation ($id: UUID!) { scanBucket(id: $id) { imported alreadyListed } }';
const SHARE = `mutation ($id: UUID!) {
  createShareLink(documentId: $id, permission: view, expiresInHours: 1) { id state }
}`;

describe('moving a document', () => {
  let db: TestDb;
  let owner: string;
  let stranger: string;
  let backend: MemoryBackend;
  let storage: StorageRegistry;
  let mover: DocumentMover;
  let source: MemoryStorage;
  let target: MemoryStorage;
  let sourceId: string;
  let targetId: string;
  let documentId: string;
  const secrets = createTestSecrets();

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(() => closeTestDb(db));

  beforeEach(async () => {
    await resetTestDb(db);
    owner = await createUser(db, 'owner@example.com');
    stranger = await createUser(db, 'stranger@example.com');
    backend = createMemoryBackend();
    storage = createStorageRegistry({ db, secrets, factory: backend.factory });
    mover = createDocumentMover({ db, storage });
    source = backend.bucket('source');
    target = backend.bucket('target');
    sourceId = await insertBucket(db, secrets, owner, { name: 'Source', bucket: 'source' });
    targetId = await insertBucket(db, secrets, owner, { name: 'Target', bucket: 'target' });
    documentId = await storeDocument();
  });

  const client = (userId = owner) => createClient(db, userId, { secrets, backend, storage, mover });

  async function storeDocument(overrides: Partial<NewDocument> = {}): Promise<string> {
    source.objects.set(OLD_KEY, { body: BODY, contentType: 'application/pdf' });
    const { id } = await insertDocument(db, {
      userId: owner,
      bucketId: sourceId,
      title: 'Report',
      filename: 'report.pdf',
      objectKey: OLD_KEY,
      contentType: 'application/pdf',
      size: BODY.length,
      sha256: SHA256,
      ...overrides,
    });
    return id;
  }

  const startMove = () => client().expectOk(MOVE, { id: documentId, bucketId: targetId });

  async function readDocument() {
    const [row] = await db.select().from(documents).where(eq(documents.id, documentId));
    return row;
  }

  const readMoves = () => db.select().from(documentMoves);

  /** Asserts the document is untouched, the other bucket empty, and the move says why. */
  async function expectFailed(reason: RegExp): Promise<void> {
    expect(await readDocument()).toMatchObject({ bucketId: sourceId, objectKey: OLD_KEY });
    await expectLiveVersionCopied(db, documentId);
    expect(source.objects.get(OLD_KEY)?.body).toEqual(BODY);
    expect([...target.objects.keys()]).toEqual([]);
    expect(await readMoves()).toMatchObject([
      { state: DocumentMoveState.Failed, error: expect.stringMatching(reason) },
    ]);
  }

  /** Holds the copy part way: the source's body does not end until `release` is called. */
  function holdCopy(): { reached: Promise<void>; release: () => void } {
    let release = (): void => undefined;
    let reach = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    source.getStream = async () =>
      Readable.from(
        (async function* () {
          reach();
          await released;
          yield BODY;
        })(),
      );
    return { reached, release };
  }

  /** Inserts the row a server that died part way leaves. */
  async function leaveMove(state: DocumentMoveState, toKey = 'new-report.pdf'): Promise<void> {
    target.objects.set(toKey, { body: BODY, contentType: 'application/pdf' });
    await db.insert(documentMoves).values({
      userId: owner,
      documentId,
      fromBucketId: sourceId,
      toBucketId: targetId,
      fromKey: OLD_KEY,
      toKey,
      state,
    });
    if (state === DocumentMoveState.Deleting) {
      await db.update(documents).set({ bucketId: targetId, objectKey: toKey }).where(eq(documents.id, documentId));
      await db.update(documentVersions).set({ objectKey: toKey }).where(eq(documentVersions.documentId, documentId));
    }
  }

  it('answers at once, then moves the bytes and the row and deletes the old object', async () => {
    const started = await startMove();
    expect(started.moveDocument).toEqual({
      id: documentId,
      bucketId: sourceId,
      move: { state: 'copying', bytesCopied: 0, error: null, toBucket: { id: targetId } },
    });
    await mover.idle();

    const moved = await readDocument();
    expect(moved).toMatchObject({ bucketId: targetId, title: 'Report', sha256: SHA256, status: DocumentStatus.Ready });
    expect(moved.objectKey).toMatch(/^[0-9a-f-]{36}-v1-report\.pdf$/);
    expect(target.objects.get(moved.objectKey)).toEqual({ body: BODY, contentType: 'application/pdf' });
    expect([...source.objects.keys()]).toEqual([]);
    expect(await readMoves()).toEqual([]);
    expect(await expectLiveVersionCopied(db, documentId)).toHaveLength(1);
  });

  it('fills in a scanned file’s missing hash, gives it an app-made key, and revokes its share links', async () => {
    await db.update(documents).set({ sha256: null }).where(eq(documents.id, documentId));
    const { createShareLink: link } = await client().expectOk(SHARE, { id: documentId });
    expect(link.state).toBe('active');
    await startMove();
    await mover.idle();
    expect((await readDocument()).sha256).toBe(SHA256);
    await expectLiveVersionCopied(db, documentId);
    const after = await client().expectOk('{ shareLinks { state } }');
    expect(after.shareLinks).toEqual([{ state: 'revoked' }]);
  });

  describe('refusals', () => {
    it('answers NOT_FOUND for another user’s document or bucket, or a missing one', async () => {
      const theirBucket = await insertBucket(db, secrets, stranger, { bucket: 'theirs' });
      const asStranger = await client(stranger).expectError(MOVE, { id: documentId, bucketId: theirBucket });
      const toTheirs = await client().expectError(MOVE, { id: documentId, bucketId: theirBucket });
      const missing = await client().expectError(MOVE, { id: MISSING_ID, bucketId: targetId });
      expect([asStranger.code, toTheirs.code, missing.code]).toEqual(Array(3).fill(ErrorCode.NotFound));
      expect(await readMoves()).toEqual([]);
    });

    it('refuses the bucket it is in, and a document still uploading', async () => {
      const same = await client().expectError(MOVE, { id: documentId, bucketId: sourceId });
      expect(same.code).toBe(ErrorCode.BadUserInput);
      await db.update(documents).set({ status: DocumentStatus.PendingUpload }).where(eq(documents.id, documentId));
      const pending = await client().expectError(MOVE, { id: documentId, bucketId: targetId });
      expect(pending.code).toBe(ErrorCode.Conflict);
    });

    it('refuses a document with more than one version, and leaves both where they are', async () => {
      const second = await insertLiveVersion(db, await readDocument());
      source.objects.set(second.objectKey, { body: BODY, contentType: 'application/pdf' });
      const error = await client().expectError(MOVE, { id: documentId, bucketId: targetId });
      expect(error).toEqual({ code: ErrorCode.Conflict, message: expect.stringMatching(/more than one version/) });
      expect(await readMoves()).toEqual([]);
      expect([...source.objects.keys()].sort()).toEqual([OLD_KEY, second.objectKey].sort());
    });

    it('refuses a bucket whose secret no longer decrypts', async () => {
      await db.update(buckets).set({ secretAccessKeyEnc: 'v1.garbage' }).where(eq(buckets.id, targetId));
      const error = await client().expectError(MOVE, { id: documentId, bucketId: targetId });
      expect(error.code).toBe(ErrorCode.BadUserInput);
    });

    it('refuses a second move of the same document while one is running', async () => {
      const held = holdCopy();
      await startMove();
      await held.reached;
      const again = await client().expectError(MOVE, { id: documentId, bucketId: targetId });
      expect(again.code).toBe(ErrorCode.Conflict);
      held.release();
      await mover.idle();
      expect((await readDocument()).bucketId).toBe(targetId);
    });

    it('refuses to delete either bucket while a document is moving between them', async () => {
      const held = holdCopy();
      await startMove();
      await held.reached;
      for (const id of [sourceId, targetId]) {
        expect((await client().expectError(REMOVE_BUCKET, { id })).code).toBe(ErrorCode.Conflict);
      }
      held.release();
      await mover.idle();
    });
  });

  describe('failures', () => {
    it('leaves everything as it was when the file cannot be read', async () => {
      source.failures.getStream = 'AccessDenied';
      await startMove();
      await mover.idle();
      await expectFailed(/could not be read.*AccessDenied/);
    });

    it('leaves everything as it was when the read breaks off part way', async () => {
      source.getStream = async () =>
        Readable.from(
          (async function* () {
            yield BODY.subarray(0, 4);
            throw new Error('socket hang up');
          })(),
        );
      await startMove();
      await mover.idle();
      await expectFailed(/could not be read/);
    });

    it('leaves everything as it was when the other bucket refuses the file', async () => {
      target.failures.uploadStream = 'AccessDenied';
      await startMove();
      await mover.idle();
      await expectFailed(/other bucket refused.*AccessDenied/);
    });

    it.each([
      ['shorter than the document', BODY.subarray(0, 4)],
      ['the right size with other bytes', Buffer.from('x'.repeat(BODY.length))],
    ])('does not move a file that is %s', async (_what, body) => {
      source.objects.set(OLD_KEY, { body, contentType: 'application/pdf' });
      await startMove();
      await mover.idle();
      expect((await readDocument()).bucketId).toBe(sourceId);
      expect([...target.objects.keys()]).toEqual([]);
      expect(await readMoves()).toMatchObject([{ state: DocumentMoveState.Failed }]);
    });

    it('does not move a scanned file that is no longer the size it was, with no hash to go by', async () => {
      await db.update(documents).set({ sha256: null }).where(eq(documents.id, documentId));
      const shorter = BODY.subarray(0, 4);
      source.objects.set(OLD_KEY, { body: shorter, contentType: 'application/pdf' });
      await startMove();
      await mover.idle();
      expect((await readDocument()).bucketId).toBe(sourceId);
      expect(source.objects.get(OLD_KEY)?.body).toEqual(shorter);
      expect([...target.objects.keys()]).toEqual([]);
    });

    it('goes back when the old object’s delete is refused, so a live link never reads as revoked', async () => {
      source.failures.delete = 'AccessDenied';
      await startMove();
      await mover.idle();
      await expectFailed(/refused to delete.*AccessDenied/);
    });

    it('keeps trying to delete the copy of a failed move', async () => {
      source.failures.getStream = 'AccessDenied';
      target.failures.delete = 'SlowDown';
      await startMove();
      await mover.idle();
      expect(await readMoves()).toMatchObject([{ state: DocumentMoveState.Cleaning }]);
      target.failures.delete = undefined;
      await mover.recover();
      await expectFailed(/could not be read/);
    });

    it('can be dismissed, and can be tried again', async () => {
      source.failures.getStream = 'AccessDenied';
      await startMove();
      await mover.idle();
      source.failures.getStream = undefined;
      const retried = await startMove();
      expect(retried.moveDocument.move).toMatchObject({ state: 'copying', error: null });
      await mover.idle();
      expect((await readDocument()).bucketId).toBe(targetId);
    });

    it('is dismissed only once it has failed, and only by its owner', async () => {
      const held = holdCopy();
      await startMove();
      await held.reached;
      const running = await client().expectOk(DISMISS, { id: documentId });
      expect(running.dismissDocumentMove.move).toEqual({ state: 'copying' });
      target.failures.head = 'SlowDown';
      held.release();
      await mover.idle();
      expect((await client(stranger).expectError(DISMISS, { id: documentId })).code).toBe(ErrorCode.NotFound);
      const dismissed = await client().expectOk(DISMISS, { id: documentId });
      expect(dismissed.dismissDocumentMove.move).toBeNull();
    });
  });

  describe('changes while it runs', () => {
    it('stops when the document is re-keyed, and leaves the re-keyed one alone', async () => {
      const held = holdCopy();
      await startMove();
      await held.reached;
      await client().expectOk(REKEY, { id: documentId });
      held.release();
      await mover.idle();
      const row = await readDocument();
      expect(row.bucketId).toBe(sourceId);
      expect(source.objects.has(row.objectKey)).toBe(true);
      expect([...target.objects.keys()]).toEqual([]);
      expect(await readMoves()).toMatchObject([{ state: DocumentMoveState.Failed }]);
    });

    it('stops when the document gains a version, and leaves both where they are', async () => {
      const held = holdCopy();
      await startMove();
      await held.reached;
      // An older version going in beside the live one, which the document's own key does not show.
      await db.insert(documentVersions).values({
        userId: owner,
        documentId,
        number: 2,
        objectKey: 'second',
        size: 1,
        contentType: 'application/pdf',
        createdBy: 'owner',
      });
      held.release();
      await mover.idle();
      await expectFailed(/changed or deleted/);
    });

    it('stops when the document is deleted, and leaves nothing in either bucket', async () => {
      const held = holdCopy();
      await startMove();
      await held.reached;
      await client().expectOk(REMOVE, { id: documentId });
      held.release();
      await mover.idle();
      expect([...source.objects.keys(), ...target.objects.keys()]).toEqual([]);
      expect(await readMoves()).toEqual([]);
    });

    it.each([DocumentMoveState.Copying, DocumentMoveState.Deleting])(
      'is not taken for a file of its own by a scan of either bucket while %s',
      async (state) => {
        await leaveMove(state);
        for (const id of [sourceId, targetId]) {
          const { scanBucket } = await client().expectOk(SCAN, { id });
          expect(scanBucket).toEqual({ imported: 0, alreadyListed: 1 });
        }
        expect(await db.select().from(documents)).toHaveLength(1);
      },
    );
  });

  describe('after a restart', () => {
    it('deletes an unfinished copy and says it was interrupted', async () => {
      await leaveMove(DocumentMoveState.Copying);
      await mover.recover();
      await expectFailed(/restarted/);
    });

    it('finishes a move whose document had already switched', async () => {
      await leaveMove(DocumentMoveState.Deleting);
      await mover.recover();
      expect(await readDocument()).toMatchObject({ bucketId: targetId, objectKey: 'new-report.pdf' });
      expect([...source.objects.keys()]).toEqual([]);
      expect([...target.objects.keys()]).toEqual(['new-report.pdf']);
      expect(await readMoves()).toEqual([]);
    });

    it('goes back when the old object still cannot be deleted', async () => {
      await leaveMove(DocumentMoveState.Deleting);
      source.failures.delete = 'AccessDenied';
      await mover.recover();
      await expectFailed(/refused to delete/);
    });

    it('keeps trying to delete the old object when the document has moved on', async () => {
      await leaveMove(DocumentMoveState.Deleting);
      await client().expectOk(REKEY, { id: documentId });
      source.failures.delete = 'AccessDenied';
      await mover.recover();
      expect(await readMoves()).toMatchObject([{ state: DocumentMoveState.Deleting }]);
      expect((await readDocument()).bucketId).toBe(targetId);
      source.failures.delete = undefined;
      await mover.recover();
      expect([...source.objects.keys()]).toEqual([]);
      expect(await readMoves()).toEqual([]);
    });

    it('leaves a move this process is working on alone', async () => {
      const held = holdCopy();
      await startMove();
      await held.reached;
      await mover.recover();
      expect(await readMoves()).toMatchObject([{ state: DocumentMoveState.Copying }]);
      held.release();
      await mover.idle();
      expect((await readDocument()).bucketId).toBe(targetId);
    });

    it('a stop abandons the copy and leaves its row for the next start', async () => {
      const held = holdCopy();
      await startMove();
      await held.reached;
      const stopped = mover.stop();
      held.release();
      await stopped;
      expect(await readMoves()).toMatchObject([{ state: DocumentMoveState.Copying }]);
      expect([...target.objects.keys()]).toEqual([]);
      await createDocumentMover({ db, storage }).recover();
      expect(await readMoves()).toMatchObject([{ state: DocumentMoveState.Failed }]);
      expect(await readDocument()).toMatchObject({ bucketId: sourceId, objectKey: OLD_KEY });
    });
  });

  it('hides a move from another user', async () => {
    await leaveMove(DocumentMoveState.Failed);
    expect((await client(stranger).expectOk('{ documentMoves { id } }')).documentMoves).toEqual([]);
    expect((await client().expectOk('{ documentMoves { id } }')).documentMoves).toHaveLength(1);
  });

  it('runs at most as many at once as it is told, and the rest in turn', async () => {
    mover = createDocumentMover({ db, storage }, { maxConcurrent: 1 });
    const held = holdCopy();
    await startMove();
    await held.reached;
    source.objects.set('second', { body: BODY, contentType: 'text/plain' });
    const second = await storeDocument({ objectKey: 'second' });
    await client().expectOk(MOVE, { id: second, bucketId: targetId });
    expect(target.inFlight.size).toBe(1);
    held.release();
    await mover.idle();
    expect(await db.select().from(documents).where(eq(documents.bucketId, targetId))).toHaveLength(2);
  });
});
