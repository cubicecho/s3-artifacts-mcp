import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import { APP_SETTINGS_DEFAULTS } from '@cubicecho/s3-artifacts-mcp-db/defaults';
import { buckets, type Document, DocumentStatus } from '@cubicecho/s3-artifacts-mcp-db/schema';
import { createRateLimiter } from '@cubicecho/server-kit/rate-limit';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus } from '../../core/wire.ts';
import { createApp } from '../../http/app.ts';
import { artifactPolicy } from '../../http/artifact-policy.ts';
import {
  closeTestDb,
  createClient,
  createTestAuth,
  createTestDb,
  createTestStorageDeps,
  createUser,
  insertBucket,
  insertDocument,
  insertLiveVersion,
  listen,
  portOf,
  resetTestDb,
  type TestDb,
  type TestStorageDeps,
} from '../helpers.ts';
import type { MemoryStorage } from '../memory-storage.ts';

// `/a/:id` over a real socket, against in-memory storage, asked by a reader with no session. Which
// host it answers on is http/artifacts.test.ts's; how a range is read is content.test.ts's.

const PAGE = Buffer.from('<!doctype html><h1>Quarterly report</h1>');
const PAGE_SHA256 = createHash('sha256').update(PAGE).digest('hex');
const UPDATED = Buffer.from('<!doctype html><h1>Quarterly report, corrected</h1>');
const UPDATED_SHA256 = createHash('sha256').update(UPDATED).digest('hex');
const SET_LIVE = 'mutation ($id: UUID!) { setLiveVersion(id: $id) { id } }';
const ETAG = `"${PAGE_SHA256}"`;
const OTHER_ETAG = `"${'0'.repeat(PAGE_SHA256.length)}"`;
/** The policy of a document whose owner never changed the CDN list. */
const SHIPPED_POLICY = artifactPolicy(APP_SETTINGS_DEFAULTS.artifactCdnHosts);
/** The policy of an answer that is no document. */
const BARE_POLICY = artifactPolicy([]);
const SET_CDN_HOSTS =
  'mutation ($hosts: [String!]!) { updateAppSettings(input: { artifactCdnHosts: $hosts }) { artifactCdnHosts } }';
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
const NOT_FOUND_BODY = JSON.stringify({ error: { code: ErrorCode.NotFound, message: 'Not found.' } });

describe('GET /a/:id', () => {
  let db: TestDb;
  let server: Server;
  let origin: string;
  let deps: TestStorageDeps;
  let bucket: MemoryStorage;
  let owner: string;
  let bucketId: string;

  beforeAll(async () => {
    db = await createTestDb();
    deps = createTestStorageDeps(db);
    server = await listen(createApp({ db, auth: createTestAuth(db).auth, limiter: createRateLimiter(), ...deps }));
    origin = `http://127.0.0.1:${portOf(server)}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await closeTestDb(db);
  });

  beforeEach(async () => {
    await resetTestDb(db);
    bucket = deps.backend.bucket('artifacts');
    bucket.objects.clear();
    delete bucket.failures.getStream;
    owner = await createUser(db, 'owner@example.com');
    bucketId = await insertBucket(db, deps.secrets, owner);
  });

  /**
   * Inserts a ready HTML page whose bytes are in the bucket.
   *
   * @param overrides - Columns to change.
   * @returns The row.
   */
  async function page(overrides: Partial<Document> = {}): Promise<Document> {
    const row = await insertDocument(db, {
      userId: owner,
      bucketId,
      title: 'Report',
      filename: 'report.html',
      contentType: 'text/html; charset=utf-8',
      size: PAGE.length,
      sha256: PAGE_SHA256,
      ...overrides,
    });
    bucket.objects.set(row.objectKey, { body: PAGE, contentType: row.contentType });
    return row;
  }

  const open = (id: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Response> =>
    fetch(`${origin}/a/${id}`, { method, headers });

  it('sends a ready document to a reader with no session', async () => {
    const { id } = await page();

    const response = await open(id);

    expect(response.status).toBe(HttpStatus.Ok);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PAGE);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(PAGE.length),
      'content-disposition': `inline; filename="report.html"; filename*=UTF-8''report.html`,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': SHIPPED_POLICY,
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'cross-origin',
      etag: ETAG,
    });
  });

  it('sends the earlier version once the owner goes back to it', async () => {
    const document = await page();
    const { objectKey } = await insertLiveVersion(db, document, { size: UPDATED.length, sha256: UPDATED_SHA256 });
    bucket.objects.set(objectKey, { body: UPDATED, contentType: document.contentType });
    const updatedEtag = `"${UPDATED_SHA256}"`;
    expect((await open(document.id)).headers.get('etag')).toBe(updatedEtag);

    await createClient(db, owner, deps).expectOk(SET_LIVE, { id: document.liveVersionId });

    // The reader still holds the newer version, which is not the current one any more.
    const response = await open(document.id, { 'if-none-match': updatedEtag });
    expect(response.status).toBe(HttpStatus.Ok);
    expect(response.headers.get('etag')).toBe(ETAG);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(PAGE);
  });

  describe('sends the sandbox, nosniff and no-referrer', () => {
    /** Expects the headers every answer under /a has, with this policy. */
    function expectWalledOff(response: Response, policy: string): void {
      expect(response.headers.get('content-security-policy')).toBe(policy);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    }

    it.each([
      'text/html; charset=utf-8',
      'image/svg+xml',
      'image/png',
      'application/pdf',
      'text/plain',
      'text/javascript',
    ])('on %s', async (contentType) => {
      const { id } = await page({ contentType });

      expectWalledOff(await open(id), SHIPPED_POLICY);
    });

    it.each([
      ['a part', { range: 'bytes=0-8' }, HttpStatus.PartialContent, SHIPPED_POLICY],
      ['a 304', { 'if-none-match': ETAG }, HttpStatus.NotModified, SHIPPED_POLICY],
      ['a range past the end', { range: 'bytes=100000-' }, HttpStatus.RangeNotSatisfiable, BARE_POLICY],
    ])('on %s', async (_case, headers, status, policy) => {
      const { id } = await page();

      const response = await open(id, headers);

      expect(response.status).toBe(status);
      expectWalledOff(response, policy);
    });

    it('on a 404', async () => {
      const response = await open(MISSING_ID);

      expect(response.status).toBe(HttpStatus.NotFound);
      expectWalledOff(response, BARE_POLICY);
    });

    it('on a 502', async () => {
      const { id } = await page();
      bucket.failures.getStream = 'AccessDenied';

      const response = await open(id);

      expect(response.status).toBe(HttpStatus.BadGateway);
      expectWalledOff(response, BARE_POLICY);
    });
  });

  it.each([
    ['another list on a 200', ['cdn.example.com', 'nas:8443'], {}, HttpStatus.Ok],
    ['another list on a 304', ['cdn.example.com', 'nas:8443'], { 'if-none-match': ETAG }, HttpStatus.NotModified],
    ['an empty list on a 200', [], {}, HttpStatus.Ok],
    ['an empty list on a 304', [], { 'if-none-match': ETAG }, HttpStatus.NotModified],
  ])('allows the CDNs of %s from the next request', async (_case, hosts, headers, status) => {
    const { id } = await page();
    await createClient(db, owner).expectOk(SET_CDN_HOSTS, { hosts });

    const response = await open(id, headers);

    expect(response.status).toBe(status);
    expect(response.headers.get('content-security-policy')).toBe(artifactPolicy(hosts));
  });

  it('answers HEAD with the headers alone', async () => {
    const { id } = await page();

    const response = await open(id, {}, 'HEAD');

    expect(response.status).toBe(HttpStatus.Ok);
    expect(response.headers.get('content-length')).toBe(String(PAGE.length));
    expect(response.headers.get('etag')).toBe(ETAG);
    expect(await response.text()).toBe('');
  });

  it('sends the part a Range asks for', async () => {
    const { id } = await page();

    const response = await open(id, { range: 'bytes=0-8' });

    expect(response.status).toBe(HttpStatus.PartialContent);
    expect(await response.text()).toBe('<!doctype');
    expect(response.headers.get('content-range')).toBe(`bytes 0-8/${PAGE.length}`);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(response.headers.get('etag')).toBe(ETAG);
  });

  it('refuses a Range past the end', async () => {
    const { id } = await page();

    const response = await open(id, { range: 'bytes=100000-' });

    expect(response.status).toBe(HttpStatus.RangeNotSatisfiable);
    expect(response.headers.get('content-range')).toBe(`bytes */${PAGE.length}`);
  });

  it.each([
    ['the part when If-Range names this version', PAGE_SHA256, ETAG, HttpStatus.PartialContent],
    ['the whole file when If-Range names another version', PAGE_SHA256, OTHER_ETAG, HttpStatus.Ok],
    ['the whole file when If-Range is a date', PAGE_SHA256, 'Wed, 23 Dec 2026 00:00:00 GMT', HttpStatus.Ok],
    ['the whole file when it has no version to name', null, ETAG, HttpStatus.Ok],
  ])('sends %s', async (_case, sha256, ifRange, status) => {
    const { id } = await page({ sha256 });

    const response = await open(id, { range: 'bytes=0-8', 'if-range': ifRange });

    expect(response.status).toBe(status);
  });

  it.each([
    ['this version', { 'if-none-match': ETAG }],
    ['this version, weakly', { 'if-none-match': `W/${ETAG}` }],
    ['this version among others', { 'if-none-match': `${OTHER_ETAG}, ${ETAG}` }],
    ['any version', { 'if-none-match': '*' }],
    ['this version, with a Range', { 'if-none-match': ETAG, range: 'bytes=0-8' }],
  ])('answers 304 to a reader who has %s, without reading the bucket', async (_case, headers) => {
    const { id } = await page();
    bucket.failures.getStream = 'AccessDenied';

    const response = await open(id, headers);

    expect(response.status).toBe(HttpStatus.NotModified);
    expect(response.headers.get('etag')).toBe(ETAG);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toBe('');
  });

  it('sends the file to a reader who has another version', async () => {
    const { id } = await page();

    const response = await open(id, { 'if-none-match': OTHER_ETAG });

    expect(response.status).toBe(HttpStatus.Ok);
  });

  it.each([ETAG, '*'])('sends a file with no checksum whole, with no ETag, to If-None-Match: %s', async (noneMatch) => {
    const { id } = await page({ sha256: null });

    const response = await open(id, { 'if-none-match': noneMatch });

    expect(response.status).toBe(HttpStatus.Ok);
    expect(response.headers.get('etag')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-cache');
  });

  describe('answers one and the same 404', () => {
    /** Expects the 404 every path under /a shares. */
    async function expectNotFound(response: Response): Promise<void> {
      expect(response.status).toBe(HttpStatus.NotFound);
      expect(await response.text()).toBe(NOT_FOUND_BODY);
      expect(response.headers.get('etag')).not.toBe(ETAG);
      expect(response.headers.get('content-disposition')).toBeNull();
    }

    it.each([MISSING_ID, 'not-a-uuid', '%ZZ', ''])('for the id "%s"', async (id) => {
      await expectNotFound(await open(id));
    });

    it('for a document still waiting for its bytes', async () => {
      const { id } = await page({ status: DocumentStatus.PendingUpload, sha256: null });

      await expectNotFound(await open(id));
    });

    it('for a file missing from its bucket', async () => {
      const { id, objectKey } = await page();
      bucket.objects.delete(objectKey);

      await expectNotFound(await open(id));
    });

    it('for a method that is not a read', async () => {
      const { id } = await page();

      await expectNotFound(await open(id, {}, 'POST'));
    });
  });

  describe('answers 502, naming no cause', () => {
    /** Expects the refusal for a file that cannot be read. */
    async function expectUnreadable(response: Response): Promise<void> {
      expect(response.status).toBe(HttpStatus.BadGateway);
      expect(await response.json()).toEqual({
        error: { code: ErrorCode.StorageError, message: 'The file could not be read.' },
      });
    }

    it('when the bucket fails', async () => {
      const { id } = await page();
      bucket.failures.getStream = 'AccessDenied';

      await expectUnreadable(await open(id));
    });

    it("when the bucket's secret no longer opens, and logs which bucket", async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const { id } = await page();
        await db.update(buckets).set({ secretAccessKeyEnc: 'not sealed' }).where(eq(buckets.id, bucketId));

        await expectUnreadable(await open(id));
        expect(logged).toHaveBeenCalledExactlyOnceWith(
          expect.stringContaining(`[documents] could not open bucket ${bucketId}: The stored secret`),
        );
      } finally {
        logged.mockRestore();
      }
    });
  });
});
