import { APP_SETTINGS_DEFAULTS } from '@cubicecho/s3-artifacts-mcp-db/defaults';
import {
  appSettings,
  type Document,
  DocumentStatus,
  documents,
  documentVersions,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOCUMENT_DEFAULTS, UPLOAD_DEFAULTS } from '../../core/defaults.ts';
import { ErrorCode } from '../../core/errors.ts';
import { DEFAULT_CONTENT_TYPE } from '../../documents/create.ts';
import { createStorageRegistry, type StorageRegistry } from '../../storage/registry.ts';
import {
  type ClientOptions,
  closeTestDb,
  createClient,
  createTestDb,
  createTestSecrets,
  createUser,
  insertBucket,
  insertDocument,
  insertLiveVersion,
  resetTestDb,
  type TestDb,
} from '../helpers.ts';
import { createMemoryBackend, type MemoryBackend } from '../memory-storage.ts';

const FIELDS = 'id userId bucketId title filename objectKey contentType size sha256 status';
const CREATE = `
  mutation ($bucketId: UUID!, $filename: String!, $contentType: String, $size: Float!) {
    createDocumentUpload(bucketId: $bucketId, filename: $filename, contentType: $contentType, size: $size) {
      uploadPath
      document { ${FIELDS} bucket { id name } }
    }
  }
`;
const RENAME = `mutation ($id: UUID!, $title: String!) { renameDocument(id: $id, title: $title) { id title filename objectKey } }`;
const SET_PUBLISHED =
  'mutation ($id: UUID!, $published: Boolean!) { setDocumentPublished(id: $id, published: $published) { id published artifactUrl } }';
const PUBLISHED = 'query ($id: UUID!) { document(where: { id: { eq: $id } }) { id published artifactUrl } }';
const DELETE = 'mutation ($id: UUID!) { deleteDocument(id: $id) }';
const CONTENT_URL =
  'query ($id: UUID!) { document(where: { id: { eq: $id } }) { contentUrl inline: contentUrl(download: false) download: contentUrl(download: true) } }';
const LIST = '{ documents { id } }';
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
/** Bigger than a GraphQL Int can hold, which is why `size` is a Float. */
const THREE_GIB = 3 * 1024 * 1024 * 1024;

describe('document resolvers', () => {
  let db: TestDb;
  let owner: string;
  let stranger: string;
  let bucketId: string;
  let backend: MemoryBackend;
  let storage: StorageRegistry;
  const secrets = createTestSecrets();

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(() => closeTestDb(db));

  beforeEach(async () => {
    await resetTestDb(db);
    owner = await createUser(db, 'owner@example.com');
    stranger = await createUser(db, 'stranger@example.com');
    bucketId = await insertBucket(db, secrets, owner);
    backend = createMemoryBackend();
    storage = createStorageRegistry({ db, secrets, factory: backend.factory });
  });

  const options = (): ClientOptions => ({ backend, secrets, storage });
  const client = () => createClient(db, owner, options());
  const other = () => createClient(db, stranger, options());

  /** Starts an upload as the owner and returns the payload. */
  async function start(variables: Record<string, unknown> = {}) {
    const { createDocumentUpload } = await client().expectOk(CREATE, {
      bucketId,
      filename: 'Quarterly report.pdf',
      contentType: 'application/pdf',
      size: 1234,
      ...variables,
    });
    return createDocumentUpload;
  }

  describe('createDocumentUpload', () => {
    it('inserts a pending document in the named bucket and says where to send it', async () => {
      const upload = await start();
      const { document } = upload;
      expect(upload.uploadPath).toBe(`/api/documents/${document.id}/content`);
      expect(document).toMatchObject({
        userId: owner,
        bucketId,
        title: 'Quarterly report',
        filename: 'Quarterly report.pdf',
        objectKey: `${document.id}-v1-Quarterly-report.pdf`,
        contentType: 'application/pdf',
        size: 1234,
        sha256: null,
        status: DocumentStatus.PendingUpload,
        bucket: { id: bucketId, name: 'Artifacts' },
      });
    });

    it('makes the document with a version 1 of the same key, and none live yet', async () => {
      const { document } = await start();
      const { document: read } = await client().expectOk(
        `query ($id: UUID!) {
          document(where: { id: { eq: $id } }) {
            liveVersion { id }
            versions { number objectKey size sha256 contentType label createdBy }
          }
        }`,
        { id: document.id },
      );
      const { objectKey, size, sha256, contentType } = document;
      expect(read).toEqual({
        liveVersion: null,
        versions: [{ number: 1, objectKey, size, sha256, contentType, label: null, createdBy: 'owner' }],
      });
    });

    it('stores a file with no type as octet-stream', async () => {
      const { document } = await start({ contentType: null });
      expect(document.contentType).toBe(DEFAULT_CONTENT_TYPE);
    });

    it('carries a size past 2 GiB as far as the limit, where an Int would fail to parse', async () => {
      const { code, message } = await client().expectError(CREATE, { bucketId, filename: 'big.iso', size: THREE_GIB });
      expect(code).toBe(ErrorCode.BadUserInput);
      expect(message).toBe('The file is larger than the 100 MiB upload limit.');
    });

    it.each([
      ['an empty file', { size: 0 }],
      ['a fractional size', { size: 1.5 }],
      ['a file over the upload limit', { size: APP_SETTINGS_DEFAULTS.maxUploadBytes + 1 }],
      ['an empty filename', { filename: '   ' }],
      ['a filename that is too long', { filename: 'x'.repeat(DOCUMENT_DEFAULTS.filenameMaxLength + 1) }],
      ['a filename with a control character', { filename: 'a\nb.txt' }],
      ['a content type that is not a MIME type', { contentType: 'pdf' }],
      ['a content type that could split a header', { contentType: 'text/plain\r\nx-evil: 1' }],
    ])('refuses %s', async (_case, variables) => {
      const { code } = await client().expectError(CREATE, {
        bucketId,
        filename: 'a.txt',
        size: 10,
        ...variables,
      });
      expect(code).toBe(ErrorCode.BadUserInput);
      expect((await client().expectOk(LIST)).documents).toEqual([]);
    });

    it('accepts exactly the upload limit', async () => {
      const { document } = await start({ size: APP_SETTINGS_DEFAULTS.maxUploadBytes });
      expect(document.size).toBe(APP_SETTINGS_DEFAULTS.maxUploadBytes);
    });

    it('reads the limit from the owner’s settings, as raised or lowered there', async () => {
      await db
        .update(appSettings)
        .set({ maxUploadBytes: THREE_GIB + 1 })
        .where(eq(appSettings.userId, owner));
      const { document } = await start({ filename: 'big.iso', size: THREE_GIB });
      expect(document.size).toBe(THREE_GIB);

      await db.update(appSettings).set({ maxUploadBytes: 1_048_576 }).where(eq(appSettings.userId, owner));
      const { code, message } = await client().expectError(CREATE, { bucketId, filename: 'a.bin', size: 1_048_577 });
      expect(code).toBe(ErrorCode.BadUserInput);
      expect(message).toBe('The file is larger than the 1 MiB upload limit.');
    });

    it('never goes past the bound in UPLOAD_DEFAULTS, whatever the row says', async () => {
      const past = UPLOAD_DEFAULTS.maxUploadBytes * 2;
      await db.update(appSettings).set({ maxUploadBytes: past }).where(eq(appSettings.userId, owner));
      const { message } = await client().expectError(CREATE, {
        bucketId,
        filename: 'huge.iso',
        size: UPLOAD_DEFAULTS.maxUploadBytes + 1,
      });
      expect(message).toBe('The file is larger than the 50 GiB upload limit.');
    });

    it('answers NOT_FOUND for someone else’s bucket and a missing one alike', async () => {
      const strangersBucket = await insertBucket(db, secrets, stranger);
      for (const id of [strangersBucket, MISSING_ID]) {
        const { code } = await client().expectError(CREATE, { bucketId: id, filename: 'a.txt', size: 1 });
        expect(code).toBe(ErrorCode.NotFound);
      }
    });

    it('refuses a bucket whose secret can no longer be decrypted, saying what to do', async () => {
      const rotated = await insertBucket(db, createTestSecrets('another-secret-0123456789abcdef0123'), owner, {
        name: 'Rotated',
      });
      const { code, message } = await client().expectError(CREATE, { bucketId: rotated, filename: 'a.txt', size: 1 });
      expect(code).toBe(ErrorCode.BadUserInput);
      expect(message).toMatch(/Rotated.*Enter it again/);
    });

    it('refuses the unauthenticated', async () => {
      const anonymous = createClient(db, null, options());
      const { code } = await anonymous.expectError(CREATE, { bucketId, filename: 'a.txt', size: 1 });
      expect(code).toBe(ErrorCode.Unauthenticated);
    });
  });

  describe('reads', () => {
    it('lists the caller’s documents through the bucket, and none of another’s', async () => {
      const { document } = await start();
      const { buckets } = await client().expectOk('{ buckets { id documents { id } } }');
      expect(buckets).toEqual([{ id: bucketId, documents: [{ id: document.id }] }]);
      expect((await other().expectOk(LIST)).documents).toEqual([]);
    });
  });

  describe('renameDocument', () => {
    it('changes the title and nothing else', async () => {
      const { document } = await start();
      const { renameDocument } = await client().expectOk(RENAME, { id: document.id, title: '  Q3 numbers ' });
      expect(renameDocument).toEqual({
        id: document.id,
        title: 'Q3 numbers',
        filename: document.filename,
        objectKey: document.objectKey,
      });
    });

    it.each([
      ['an empty title', '  '],
      ['a title that is too long', 'x'.repeat(DOCUMENT_DEFAULTS.titleMaxLength + 1)],
    ])('refuses %s', async (_case, title) => {
      const { document } = await start();
      expect((await client().expectError(RENAME, { id: document.id, title })).code).toBe(ErrorCode.BadUserInput);
    });

    it('answers NOT_FOUND for someone else’s document, and leaves it alone', async () => {
      const { document } = await start();
      expect((await other().expectError(RENAME, { id: document.id, title: 'Mine' })).code).toBe(ErrorCode.NotFound);
      const [row] = await db.select().from(documents).where(eq(documents.id, document.id));
      expect(row.title).toBe('Quarterly report');
    });
  });

  describe('setDocumentPublished', () => {
    const APP_ORIGIN = 'http://docs.example.com:3005';
    const publisher = () => createClient(db, owner, { ...options(), origin: APP_ORIGIN });

    /** Makes a document whose bytes have arrived. */
    async function ready(): Promise<string> {
      const { document } = await start();
      await db.update(documents).set({ status: DocumentStatus.Ready }).where(eq(documents.id, document.id));
      return document.id;
    }

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('finds a new document not published, with no artifact URL', async () => {
      const id = await ready();
      expect((await publisher().expectOk(PUBLISHED, { id })).document).toEqual({
        id,
        published: false,
        artifactUrl: null,
      });
    });

    it('publishes a document at the address the app was reached at', async () => {
      vi.stubEnv('ARTIFACT_ORIGIN', undefined);
      const id = await ready();
      const published = { id, published: true, artifactUrl: `${APP_ORIGIN}/a/${id}` };
      expect((await publisher().expectOk(SET_PUBLISHED, { id, published: true })).setDocumentPublished).toEqual(
        published,
      );
      expect((await publisher().expectOk(PUBLISHED, { id })).document).toEqual(published);
    });

    it('publishes it on the content host when there is one', async () => {
      vi.stubEnv('ARTIFACT_ORIGIN', 'https://pages.example.com/');
      const id = await ready();
      const { setDocumentPublished } = await publisher().expectOk(SET_PUBLISHED, { id, published: true });
      expect(setDocumentPublished.artifactUrl).toBe(`https://pages.example.com/a/${id}`);
    });

    it('refuses to publish a document still uploading', async () => {
      const { document } = await start();
      const { code } = await publisher().expectError(SET_PUBLISHED, { id: document.id, published: true });
      expect(code).toBe(ErrorCode.Conflict);
      expect((await publisher().expectOk(PUBLISHED, { id: document.id })).document.published).toBe(false);
    });

    it('unpublishes a document that is published before its bytes arrive', async () => {
      const { document } = await start();
      await db.update(documents).set({ published: true }).where(eq(documents.id, document.id));
      const { setDocumentPublished } = await publisher().expectOk(SET_PUBLISHED, { id: document.id, published: false });
      expect(setDocumentPublished).toEqual({ id: document.id, published: false, artifactUrl: null });
    });

    it.each([true, false])(
      'answers NOT_FOUND for someone else’s document, and leaves it alone (%s)',
      async (published) => {
        const id = await ready();
        await db.update(documents).set({ published: !published }).where(eq(documents.id, id));
        expect((await other().expectError(SET_PUBLISHED, { id, published })).code).toBe(ErrorCode.NotFound);
        expect((await publisher().expectOk(PUBLISHED, { id })).document.published).toBe(!published);
      },
    );

    it('refuses the unauthenticated', async () => {
      const id = await ready();
      const anyone = createClient(db, null, options());
      expect((await anyone.expectError(SET_PUBLISHED, { id, published: true })).code).toBe(ErrorCode.Unauthenticated);
    });
  });

  describe('deleteDocument', () => {
    it('deletes the object, then the row', async () => {
      const { document } = await start();
      const bucket = backend.bucket('artifacts');
      bucket.objects.set(document.objectKey, { body: Buffer.from('bytes'), contentType: 'application/pdf' });
      expect(await client().expectOk(DELETE, { id: document.id })).toEqual({ deleteDocument: true });
      expect(bucket.objects.has(document.objectKey)).toBe(false);
      expect((await client().expectOk(LIST)).documents).toEqual([]);
    });

    it('deletes a document whose object is already gone', async () => {
      const { document } = await start();
      expect(await client().expectOk(DELETE, { id: document.id })).toEqual({ deleteDocument: true });
    });

    it('keeps the document when the bucket refuses the delete', async () => {
      const { document } = await start();
      backend.bucket('artifacts').failures.delete = 'AccessDenied';
      const { code } = await client().expectError(DELETE, { id: document.id });
      expect(code).toBe(ErrorCode.StorageError);
      expect((await client().expectOk(LIST)).documents).toEqual([{ id: document.id }]);
    });

    describe('a document with two versions', () => {
      let document: Document;
      let keys: string[];

      beforeEach(async () => {
        document = await insertDocument(db, { userId: owner, bucketId });
        const second = await insertLiveVersion(db, document);
        keys = [document.objectKey, second.objectKey];
        for (const key of keys) {
          backend.bucket('artifacts').objects.set(key, { body: Buffer.from('bytes'), contentType: 'text/plain' });
        }
      });

      it('deletes both objects and both versions', async () => {
        expect(await client().expectOk(DELETE, { id: document.id })).toEqual({ deleteDocument: true });
        expect([...backend.bucket('artifacts').objects.keys()]).toEqual([]);
        expect(await db.select().from(documentVersions)).toEqual([]);
      });

      it('still serves the live version when the bucket refuses part way, and finishes when tried again', async () => {
        const bucket = backend.bucket('artifacts');
        const remove = bucket.delete;
        bucket.delete = async (asked) => {
          if (asked.includes(keys[1])) {
            throw Object.assign(new Error('refused'), { name: 'SlowDown' });
          }
          await remove(asked);
        };
        const { code, message } = await client().expectError(DELETE, { id: document.id });
        expect(code).toBe(ErrorCode.StorageError);
        expect(message).toMatch(/SlowDown.*Only 1 of its older versions/);
        expect([...bucket.objects.keys()]).toEqual([keys[1]]);
        expect((await client().expectOk(LIST)).documents).toEqual([{ id: document.id }]);

        bucket.delete = remove;
        await client().expectOk(DELETE, { id: document.id });
        expect([...bucket.objects.keys()]).toEqual([]);
        expect((await client().expectOk(LIST)).documents).toEqual([]);
      });
    });

    it('answers NOT_FOUND for someone else’s document, and keeps it', async () => {
      const { document } = await start();
      expect((await other().expectError(DELETE, { id: document.id })).code).toBe(ErrorCode.NotFound);
      expect((await client().expectOk(LIST)).documents).toEqual([{ id: document.id }]);
    });
  });

  describe('Document.contentUrl', () => {
    it('signs a relative URL, inline by default and an attachment when asked', async () => {
      const { document } = await start();
      const { document: read } = await client().expectOk(CONTENT_URL, { id: document.id });
      const path = `/api/documents/${document.id}/content?t=`;
      expect(read.contentUrl.startsWith(path)).toBe(true);
      expect(read.contentUrl).not.toContain('download=');
      expect(read.inline.startsWith(path)).toBe(true);
      expect(read.download).toMatch(new RegExp(`^${path.replace('?', '\\?')}[^&]+&download=1$`));
    });

    it('asks for the id, not NOT_FOUND, when other columns are selected without it', async () => {
      // drizzle-graphql adds the primary key only when a query names no column at all.
      const { document } = await start();
      const query = 'query ($id: UUID!) { document(where: { id: { eq: $id } }) { title contentUrl } }';
      const error = await client().expectError(query, { id: document.id });
      expect(error.code).toBe(ErrorCode.BadUserInput);
      expect(error.message).toMatch(/Select `id` alongside Document\.contentUrl/);
    });
  });
});
