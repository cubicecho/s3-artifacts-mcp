import { APP_SETTINGS_DEFAULTS } from '@cubicecho/s3-artifacts-mcp-db/defaults';
import {
  appSettings,
  type Document,
  DocumentStatus,
  type DocumentVersion,
  documents,
  shareLinks,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SHARE_LINK_DEFAULTS } from '../../core/defaults.ts';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus, MS_PER_SECOND, SECONDS_PER_HOUR } from '../../core/wire.ts';
import { expiryHoursSchema } from '../../share-links/expiry.ts';
import { ShareLinkState, shareLinkState } from '../../share-links/state.ts';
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

// Share links over in-memory storage: what each is signed with, its URL and state, removing one, and revoking them
// all by re-keying the document. The fetch is the backend's, which answers a presigned URL as a bucket would.

const LINK_FIELDS = 'id documentId label permission objectKey expiresAt createdBy url state';
const CREATE = `
  mutation ($documentId: UUID!, $permission: ShareLinkPermission, $expiresInHours: Int, $label: String) {
    createShareLink(documentId: $documentId, permission: $permission, expiresInHours: $expiresInHours, label: $label) {
      ${LINK_FIELDS}
    }
  }
`;
const DELETE = 'mutation ($id: UUID!) { deleteShareLink(id: $id) }';
const REKEY = 'mutation ($id: UUID!) { rekeyDocument(id: $id) { id objectKey } }';
const LINKS = `query ($id: UUID!) { document(where: { id: { eq: $id } }) { shareLinks { ${LINK_FIELDS} } } }`;
const ALL_LINKS = '{ shareLinks { id state } }';
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
const BODY = Buffer.from('%PDF-1.4 the quarterly numbers');
/** A `BETTER_AUTH_SECRET` other than the one everything was sealed with. */
const ROTATED_SECRET = 'rotated-0123456789abcdef0123456789';
/** When the tests pretend it is, so expiries are exact. */
const NOW = new Date('2026-11-19T12:00:00.000Z');

describe('share links', () => {
  let db: TestDb;
  let owner: string;
  let stranger: string;
  let bucketId: string;
  let backend: MemoryBackend;
  let bucket: MemoryStorage;
  let storage: StorageRegistry;
  let document: Document;
  const secrets = createTestSecrets();

  beforeAll(async () => {
    db = await createTestDb();
  });

  afterAll(() => closeTestDb(db));

  beforeEach(async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    await resetTestDb(db);
    owner = await createUser(db, 'owner@example.com');
    stranger = await createUser(db, 'stranger@example.com');
    bucketId = await insertBucket(db, secrets, owner);
    backend = createMemoryBackend();
    bucket = backend.bucket('artifacts');
    storage = createStorageRegistry({ db, secrets, factory: backend.factory });
    document = await storeDocument();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const options = (): ClientOptions => ({ backend, secrets, storage });
  const client = () => createClient(db, owner, options());
  const other = () => createClient(db, stranger, options());

  /**
   * Inserts a ready document whose bytes are in the bucket.
   *
   * @param overrides - Columns to change.
   * @returns The row.
   */
  async function storeDocument(overrides: Partial<Document> = {}): Promise<Document> {
    const row = await insertDocument(db, {
      userId: owner,
      bucketId,
      filename: 'Quarterly report.pdf',
      contentType: 'application/pdf',
      size: BODY.length,
      ...overrides,
    });
    bucket.objects.set(row.objectKey, { body: BODY, contentType: 'binary/octet-stream' });
    return row;
  }

  /** Makes a link as the owner and returns it. */
  async function share(variables: Record<string, unknown> = {}) {
    const { createShareLink } = await client().expectOk(CREATE, { documentId: document.id, ...variables });
    return createShareLink;
  }

  /** Reads the document's object key again. */
  async function currentKey(): Promise<string> {
    const [row] = await db.select().from(documents).where(eq(documents.id, document.id));
    return row.objectKey;
  }

  describe('createShareLink', () => {
    it('takes the owner’s defaults for what it is not told', async () => {
      const link = await share();
      expect(link).toMatchObject({
        documentId: document.id,
        label: null,
        permission: APP_SETTINGS_DEFAULTS.defaultLinkPermission,
        objectKey: document.objectKey,
        createdBy: 'owner',
        state: ShareLinkState.Active,
      });
      const lifetimeMs = new Date(link.expiresAt).getTime() - NOW.getTime();
      expect(lifetimeMs).toBe(APP_SETTINGS_DEFAULTS.defaultLinkExpiryHours * SECONDS_PER_HOUR * MS_PER_SECOND);
      const signedFor = new URL(link.url).searchParams.get('expires');
      expect(Number(signedFor)).toBe(APP_SETTINGS_DEFAULTS.defaultLinkExpiryHours * SECONDS_PER_HOUR);
    });

    it('takes the defaults as the owner changed them', async () => {
      await db
        .update(appSettings)
        .set({ defaultLinkExpiryHours: 72, defaultLinkPermission: 'view' })
        .where(eq(appSettings.userId, owner));
      const link = await share();
      expect(link.permission).toBe('view');
      expect(new URL(link.url).searchParams.get('expires')).toBe(String(72 * SECONDS_PER_HOUR));
    });

    it('signs a download as an attachment under the filename, with the document’s type', async () => {
      const link = await share({ permission: 'download', expiresInHours: 1 });
      const response = await backend.fetch(link.url);
      expect(Buffer.from(await response.arrayBuffer()).equals(BODY)).toBe(true);
      expect(response.headers.get('content-type')).toBe('application/pdf');
      expect(response.headers.get('content-disposition')).toBe(
        `attachment; filename="Quarterly report.pdf"; filename*=UTF-8''Quarterly%20report.pdf`,
      );
    });

    it('signs a view as inline', async () => {
      const link = await share({ permission: 'view', expiresInHours: 1 });
      const response = await backend.fetch(link.url);
      expect(response.headers.get('content-disposition')).toMatch(/^inline; filename="Quarterly report.pdf"/);
      expect(response.headers.get('content-type')).toBe('application/pdf');
    });

    it.each([SHARE_LINK_DEFAULTS.minExpiryHours, SHARE_LINK_DEFAULTS.maxExpiryHours])(
      'lasts exactly %i hours when asked',
      async (hours) => {
        const link = await share({ expiresInHours: hours });
        expect(new Date(link.expiresAt).getTime() - NOW.getTime()).toBe(hours * SECONDS_PER_HOUR * MS_PER_SECOND);
        expect(new URL(link.url).searchParams.get('expires')).toBe(String(hours * SECONDS_PER_HOUR));
      },
    );

    it.each([
      ['no time at all', 0],
      ['a negative expiry', -1],
      ['more than 7 days', SHARE_LINK_DEFAULTS.maxExpiryHours + 1],
    ])('refuses %s', async (_case, expiresInHours) => {
      const { code, message } = await client().expectError(CREATE, { documentId: document.id, expiresInHours });
      expect(code).toBe(ErrorCode.BadUserInput);
      expect(message).toMatch(/A share link lasts at/);
      expect(await db.select().from(shareLinks)).toEqual([]);
    });

    it('refuses an expiry that is not a whole number of hours', () => {
      // GraphQL's Int refuses 1.5 before the resolver runs; the schema refuses it for any other caller.
      const parsed = expiryHoursSchema.safeParse(1.5);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toBe('A share link lasts a whole number of hours.');
    });

    it('trims a label, and keeps a blank one as none', async () => {
      expect((await share({ label: '  For Dana ' })).label).toBe('For Dana');
      expect((await share({ label: '   ' })).label).toBeNull();
    });

    it('refuses a label that is too long', async () => {
      const label = 'x'.repeat(SHARE_LINK_DEFAULTS.labelMaxLength + 1);
      expect((await client().expectError(CREATE, { documentId: document.id, label })).code).toBe(
        ErrorCode.BadUserInput,
      );
    });

    it('stores the URL sealed, never in the clear', async () => {
      const link = await share();
      const [row] = await db.select().from(shareLinks).where(eq(shareLinks.id, link.id));
      expect(row.urlEnc).not.toContain('memory.test');
      expect(row.urlEnc.startsWith('v1.')).toBe(true);
    });

    it('refuses a document still uploading', async () => {
      const pending = await storeDocument({ status: DocumentStatus.PendingUpload });
      const { code } = await client().expectError(CREATE, { documentId: pending.id });
      expect(code).toBe(ErrorCode.Conflict);
    });

    it('answers NOT_FOUND for someone else’s document and a missing one alike', async () => {
      for (const documentId of [document.id, MISSING_ID]) {
        expect((await other().expectError(CREATE, { documentId })).code).toBe(ErrorCode.NotFound);
      }
    });

    it('refuses a bucket whose secret can no longer be decrypted', async () => {
      const rotatedSecrets = createTestSecrets(ROTATED_SECRET);
      const rotated = createClient(db, owner, {
        backend,
        secrets: rotatedSecrets,
        storage: createStorageRegistry({ db, secrets: rotatedSecrets, factory: backend.factory }),
      });
      const { code, message } = await rotated.expectError(CREATE, { documentId: document.id });
      expect(code).toBe(ErrorCode.BadUserInput);
      expect(message).toMatch(/Enter it again/);
    });
  });

  describe('ShareLink.url and state', () => {
    it('opens the URL for the owner, the same one the mutation answered', async () => {
      const link = await share();
      const { document: read } = await client().expectOk(LINKS, { id: document.id });
      expect(read.shareLinks).toEqual([link]);
    });

    it('answers null for a URL sealed under a secret that has since changed', async () => {
      await share();
      const rotated = createClient(db, owner, { ...options(), secrets: createTestSecrets(ROTATED_SECRET) });
      const { document: read } = await rotated.expectOk(LINKS, { id: document.id });
      expect(read.shareLinks[0].url).toBeNull();
      expect(read.shareLinks[0].state).toBe(ShareLinkState.Active);
    });

    it('is expired once its time is up', async () => {
      const link = await share({ expiresInHours: 1 });
      vi.setSystemTime(new Date(NOW.getTime() + SECONDS_PER_HOUR * MS_PER_SECOND));
      expect((await client().expectOk(ALL_LINKS)).shareLinks).toEqual([{ id: link.id, state: ShareLinkState.Expired }]);
    });

    it('asks for the id, not NOT_FOUND, when it is left out of the selection', async () => {
      await share();
      const error = await client().expectError('{ shareLinks { label url } }');
      expect(error.code).toBe(ErrorCode.BadUserInput);
      expect(error.message).toMatch(/Select `id` alongside ShareLink\.url/);
    });

    it('decides revoked over expired', () => {
      const past = new Date(NOW.getTime() - 1);
      expect(shareLinkState({ isAtVersionKey: false, expiresAt: past }, NOW)).toBe(ShareLinkState.Revoked);
      expect(shareLinkState({ isAtVersionKey: true, expiresAt: past }, NOW)).toBe(ShareLinkState.Expired);
      expect(shareLinkState({ isAtVersionKey: true, expiresAt: NOW }, NOW)).toBe(ShareLinkState.Expired);
    });
  });

  describe('deleteShareLink', () => {
    it('removes the link from the list, and the URL still opens', async () => {
      const link = await share();
      expect(await client().expectOk(DELETE, { id: link.id })).toEqual({ deleteShareLink: true });
      expect((await client().expectOk(ALL_LINKS)).shareLinks).toEqual([]);
      expect((await backend.fetch(link.url)).status).toBe(HttpStatus.Ok);
    });

    it('answers NOT_FOUND for someone else’s link, and keeps it', async () => {
      const link = await share();
      for (const id of [link.id, MISSING_ID]) {
        expect((await other().expectError(DELETE, { id })).code).toBe(ErrorCode.NotFound);
      }
      expect((await client().expectOk(ALL_LINKS)).shareLinks).toHaveLength(1);
    });

    it('goes with its document', async () => {
      await share();
      await db.delete(documents).where(eq(documents.id, document.id));
      expect(await db.select().from(shareLinks)).toEqual([]);
    });
  });

  describe('rekeyDocument', () => {
    it('moves the object to a new key, so every old link is revoked and answers 404', async () => {
      const first = await share();
      const second = await share({ permission: 'view' });
      const { rekeyDocument } = await client().expectOk(REKEY, { id: document.id });

      expect(rekeyDocument.objectKey).not.toBe(document.objectKey);
      expect(rekeyDocument.objectKey).toMatch(/^[0-9a-f-]{36}-v1-Quarterly-report\.pdf$/);
      expect(bucket.objects.has(document.objectKey)).toBe(false);
      expect(bucket.objects.get(rekeyDocument.objectKey)?.body.equals(BODY)).toBe(true);
      for (const link of [first, second]) {
        expect((await backend.fetch(link.url)).status).toBe(HttpStatus.NotFound);
      }
      const states = (await client().expectOk(ALL_LINKS)).shareLinks.map((link: { state: string }) => link.state);
      expect(states).toEqual([ShareLinkState.Revoked, ShareLinkState.Revoked]);

      const fresh = await share();
      expect(fresh.state).toBe(ShareLinkState.Active);
      expect((await backend.fetch(fresh.url)).status).toBe(HttpStatus.Ok);
    });

    it('moves a scanned file from the owner’s key to one the app makes', async () => {
      const scanned = await storeDocument({ objectKey: 'reports/2026/q3.pdf', filename: 'q3.pdf', sha256: null });
      const { rekeyDocument } = await client().expectOk(REKEY, { id: scanned.id });
      expect(rekeyDocument.objectKey).toMatch(/^[0-9a-f-]{36}-v1-q3\.pdf$/);
      expect(bucket.objects.has('reports/2026/q3.pdf')).toBe(false);
    });

    it('changes nothing when the bucket refuses the copy', async () => {
      const link = await share();
      bucket.failures.copy = 'AccessDenied';
      const { code } = await client().expectError(REKEY, { id: document.id });
      expect(code).toBe(ErrorCode.StorageError);
      expect(await currentKey()).toBe(document.objectKey);
      expect((await backend.fetch(link.url)).status).toBe(HttpStatus.Ok);
    });

    it('undoes the move when the old object cannot be deleted, since its links would still work', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const link = await share();
      bucket.failures.delete = 'AccessDenied';
      const { code, message } = await client().expectError(REKEY, { id: document.id });
      expect(code).toBe(ErrorCode.StorageError);
      expect(message).toMatch(/AccessDenied.*could not be revoked\. Nothing was changed/);
      expect(await currentKey()).toBe(document.objectKey);
      await expectLiveVersionCopied(db, document.id);
      expect((await client().expectOk(ALL_LINKS)).shareLinks[0].state).toBe(ShareLinkState.Active);
      expect((await backend.fetch(link.url)).status).toBe(HttpStatus.Ok);
      errors.mockRestore();
    });

    describe('a document with two versions', () => {
      const NEW_BODY = Buffer.from('%PDF-1.4 the corrected numbers');
      let second: DocumentVersion;
      let toFirst: { id: string; url: string };
      let toSecond: { id: string; url: string };

      beforeEach(async () => {
        toFirst = await share();
        second = await insertLiveVersion(db, document, { size: NEW_BODY.length });
        bucket.objects.set(second.objectKey, { body: NEW_BODY, contentType: 'application/pdf' });
        toSecond = await share();
      });

      /** Every link's state, by its id. */
      async function states(): Promise<Record<string, string>> {
        const { shareLinks: links } = await client().expectOk(ALL_LINKS);
        return Object.fromEntries(links.map((link: { id: string; state: string }) => [link.id, link.state]));
      }

      /** What each link opens, or its status when it does not. */
      async function opened(link: { url: string }): Promise<string | number> {
        const response = await backend.fetch(link.url);
        return response.ok ? response.text() : response.status;
      }

      it('keeps a link on the version it was made for, active, when another goes live', async () => {
        expect(await states()).toEqual({
          [toFirst.id]: ShareLinkState.Active,
          [toSecond.id]: ShareLinkState.Active,
        });
        expect([await opened(toFirst), await opened(toSecond)]).toEqual([BODY.toString(), NEW_BODY.toString()]);
      });

      it('revokes the links to both, and keeps both files', async () => {
        await client().expectOk(REKEY, { id: document.id });
        expect(await states()).toEqual({
          [toFirst.id]: ShareLinkState.Revoked,
          [toSecond.id]: ShareLinkState.Revoked,
        });
        expect([await opened(toFirst), await opened(toSecond)]).toEqual([HttpStatus.NotFound, HttpStatus.NotFound]);

        const versions = await expectLiveVersionCopied(db, document.id);
        const keys = versions.map(({ objectKey }) => objectKey);
        expect(keys).toEqual([
          expect.stringMatching(/^[0-9a-f-]{36}-v1-Quarterly-report\.pdf$/),
          expect.stringMatching(/^[0-9a-f-]{36}-v2-Quarterly-report\.pdf$/),
        ]);
        expect([...bucket.objects.keys()].sort()).toEqual([...keys].sort());
        expect(keys.map((key) => bucket.objects.get(key)?.body)).toEqual([BODY, NEW_BODY]);
        expect(await currentKey()).toBe(keys[1]);
      });

      it('says some links were already revoked when the bucket refuses part way, and finishes when tried again', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const remove = bucket.delete;
        bucket.delete = async (keys) => {
          if (keys.includes(document.objectKey)) {
            throw Object.assign(new Error('refused'), { name: 'AccessDenied' });
          }
          await remove(keys);
        };
        const { code, message } = await client().expectError(REKEY, { id: document.id });
        expect(code).toBe(ErrorCode.StorageError);
        expect(message).toMatch(/could not be revoked\. The links to 1 of its 2 versions were already revoked/);
        expect(await states()).toEqual({
          [toFirst.id]: ShareLinkState.Active,
          [toSecond.id]: ShareLinkState.Revoked,
        });
        expect([await opened(toFirst), await opened(toSecond)]).toEqual([BODY.toString(), HttpStatus.NotFound]);
        await expectLiveVersionCopied(db, document.id);
        expect(bucket.objects.size).toBe(2);

        bucket.delete = remove;
        await client().expectOk(REKEY, { id: document.id });
        expect(await states()).toEqual({
          [toFirst.id]: ShareLinkState.Revoked,
          [toSecond.id]: ShareLinkState.Revoked,
        });
        errors.mockRestore();
      });

      it('revokes the links to every stored version when an older one never got its bytes', async () => {
        // Version 3's upload never finished, and version 4 went live after it.
        const unstored = await insertLiveVersion(db, document);
        const fourth = await insertLiveVersion(db, document, { size: NEW_BODY.length });
        bucket.objects.set(fourth.objectKey, { body: NEW_BODY, contentType: 'application/pdf' });

        await client().expectOk(REKEY, { id: document.id });

        expect(await states()).toEqual({
          [toFirst.id]: ShareLinkState.Revoked,
          [toSecond.id]: ShareLinkState.Revoked,
        });
        const versions = await expectLiveVersionCopied(db, document.id);
        expect(versions[2].objectKey).toBe(unstored.objectKey);
        expect(bucket.objects.size).toBe(3);
      });

      it('says the bucket could not be checked when it refuses to look for an older version', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        bucket.failures.head = 'AccessDenied';

        const { code, message } = await client().expectError(REKEY, { id: document.id });

        expect(code).toBe(ErrorCode.StorageError);
        expect(message).toMatch(/could not be checked.*AccessDenied.*already revoked/);
        errors.mockRestore();
      });
    });

    it('refuses a document whose live version has no object, changing nothing', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      bucket.objects.delete(document.objectKey);

      const { code, message } = await client().expectError(REKEY, { id: document.id });

      expect(code).toBe(ErrorCode.StorageError);
      expect(message).toMatch(/refused to copy.*NoSuchKey/);
      expect(await currentKey()).toBe(document.objectKey);
      errors.mockRestore();
    });

    it('refuses a document still uploading', async () => {
      const pending = await storeDocument({ status: DocumentStatus.PendingUpload });
      expect((await client().expectError(REKEY, { id: pending.id })).code).toBe(ErrorCode.Conflict);
    });

    it('answers NOT_FOUND for someone else’s document, and leaves it where it is', async () => {
      expect((await other().expectError(REKEY, { id: document.id })).code).toBe(ErrorCode.NotFound);
      expect(await currentKey()).toBe(document.objectKey);
    });
  });
});
