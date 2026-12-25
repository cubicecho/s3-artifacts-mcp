import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import { APP_SETTINGS_DEFAULTS } from '@cubicecho/s3-artifacts-mcp-db/defaults';
import {
  apikeys,
  appSettings,
  buckets,
  type Document,
  DocumentStatus,
  DocumentVersionCreator,
  documents,
  documentTags,
  type NewDocument,
  ShareLinkCreator,
  shareLinks,
  tags,
} from '@cubicecho/s3-artifacts-mcp-db/schema';
import { createRateLimiter } from '@cubicecho/server-kit/rate-limit';
import { bothEras, type Client } from '@cubicecho/server-kit/testing';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Auth } from '../../auth/better-auth.ts';
import { HTTP_DEFAULTS, MCP_DEFAULTS, UPLOAD_DEFAULTS } from '../../core/defaults.ts';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus, MS_PER_SECOND, SECONDS_PER_MINUTE } from '../../core/wire.ts';
import { sweepPendingUploads } from '../../documents/sweep.ts';
import { listVersions, makeVersionLive } from '../../documents/versions.ts';
import { createApp } from '../../http/app.ts';
import { BUCKET_READ_ONLY, NO_SUCH_DOCUMENT, NO_SUCH_VERSION } from '../../mcp/access.ts';
import { mcpPath } from '../../mcp/endpoint.ts';
import { WRITE_TOOLS } from '../../mcp/tools.ts';
import { FILE_PLACEHOLDER } from '../../mcp/uploads.ts';
import {
  closeTestDb,
  createClient,
  createSessionToken,
  createTestAuth,
  createTestDb,
  createTestStorageDeps,
  createUser,
  expectLiveVersionCopied,
  insertBucket,
  insertDocument,
  insertLiveVersion,
  type TestClient,
  type TestDb,
  type TestStorageDeps,
} from '../helpers.ts';
import type { MemoryStorage } from '../memory-storage.ts';

// The real app over a real socket, and the SDK's own client on each protocol era: what an agent actually does. The
// buckets live in the in-memory backend, whose fetch answers presigned GETs and PUTs as S3 would.

const REKEY = 'mutation ($id: UUID!) { rekeyDocument(id: $id) { id } }';
const DELETE = 'mutation ($id: UUID!) { deleteDocument(id: $id) }';

/** What a tool answered, read the way an agent reads it. */
interface ToolCall {
  isError: boolean;
  /** The first text block: the JSON result, or the failure. */
  text: string;
  /** The JSON result, parsed. Empty on a failure. */
  data: Record<string, unknown>;
  /** Every content block after the first. */
  more: Array<{ type: string; text?: string; resource?: { uri: string; mimeType?: string; blob?: string } }>;
}

/** A share link as the tools answer it. */
interface ShareLinkResult {
  url: string;
  permission: string;
  expiresAt: string;
  label: string | null;
}

/** JSON-RPC's code for invalid params, which SDK 2 answers a call to a tool the server doesn't offer with. */
const INVALID_PARAMS = -32_602;

/** Slugs of the buckets each test uses. */
const SLUG = { writable: 'artifacts', readOnly: 'notes', off: 'archive', theirs: 'theirs' } as const;

describe.each(await bothEras())('/mcp/b/:slug, %s era', (_era, connectOn) => {
  let db: TestDb;
  let auth: Auth;
  let deps: TestStorageDeps;
  let server: Server;
  let origin: string;
  let owner: string;
  let ownerKey: string;
  let otherKey: string;
  let writableId: string;
  let readOnlyId: string;
  let artifacts: MemoryStorage;
  const clients: Client[] = [];

  /**
   * Adds a document to a bucket straight through Drizzle, its bytes in the memory bucket when it is ready.
   *
   * @param bucketId - The bucket.
   * @param bucketName - The memory bucket behind it.
   * @param values - Columns to set.
   * @param [body] - Its bytes.
   * @returns The row.
   */
  async function document(
    bucketId: string,
    bucketName: string,
    values: Partial<NewDocument> & { filename: string },
    body: Buffer | string = 'hello',
  ) {
    const bytes = Buffer.from(body);
    const row = await insertDocument(db, { userId: owner, bucketId, size: bytes.length, ...values });
    deps.backend.bucket(bucketName).objects.set(row.objectKey, { body: bytes, contentType: row.contentType });
    return row;
  }

  /**
   * Connects the SDK's client to a bucket's endpoint.
   *
   * @param slug - The bucket.
   * @param [headers] - What every request carries: the owner's key unless a test says otherwise.
   * @returns The client.
   */
  async function connect(
    slug: string,
    headers: Record<string, string> = { authorization: `Bearer ${ownerKey}` },
  ): Promise<Client> {
    const url = new URL(mcpPath(slug), origin);
    const client = await connectOn({ fetch: (request) => fetch(request) }, { url: url.href, headers });
    clients.push(client);
    return client;
  }

  /**
   * Connects to a bucket's endpoint and lists its tools: what a request that gets through the key and the bucket
   * answers.
   *
   * @param slug - The bucket.
   * @param headers - What every request carries.
   * @returns The tools' names, sorted.
   */
  async function toolNames(slug: string, headers: Record<string, string>): Promise<string[]> {
    const client = await connect(slug, headers);
    const { tools } = await client.listTools();
    return tools.map((tool) => tool.name).sort();
  }

  /**
   * Calls a tool.
   *
   * @param client - A connected client.
   * @param name - The tool.
   * @param [args] - Its arguments.
   * @returns What it answered.
   */
  async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolCall> {
    const result = await client.callTool({ name, arguments: args });
    const [first, ...more] = result.content as ToolCall['more'];
    const text = first?.text ?? '';
    const isError = result.isError === true;
    return { isError, text, data: isError ? {} : JSON.parse(text), more };
  }

  /**
   * Calls a tool that must succeed.
   *
   * @param client - A connected client.
   * @param name - The tool.
   * @param [args] - Its arguments.
   * @returns Its JSON result.
   */
  async function ok(client: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await call(client, name, args);
    if (result.isError) {
      throw new Error(`${name} failed: ${result.text}`);
    }
    return result.data;
  }

  /**
   * Sends one raw JSON-RPC request, as a client that is not the SDK's might. Only for what the route refuses before
   * the door: a request that gets through is checked with a real client.
   *
   * @param slug - The bucket.
   * @param headers - The request's headers.
   * @param [body] - The body.
   * @returns The response.
   */
  function post(slug: string, headers: Record<string, string>, body = '') {
    return fetch(new URL(mcpPath(slug), origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: body === '' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) : body,
    });
  }

  beforeAll(async () => {
    db = await createTestDb();
    auth = createTestAuth(db).auth;
    deps = createTestStorageDeps(db);
    owner = await createUser(db, 'owner@example.com');
    const other = await createUser(db, 'other@example.com');
    ownerKey = (await auth.api.createApiKey({ body: { userId: owner, name: 'agent', rateLimitEnabled: false } })).key;
    otherKey = (await auth.api.createApiKey({ body: { userId: other, name: 'agent', rateLimitEnabled: false } })).key;

    writableId = await insertBucket(db, deps.secrets, owner, {
      slug: SLUG.writable,
      bucket: 'artifacts',
      mcpEnabled: true,
      mcpWritable: true,
    });
    readOnlyId = await insertBucket(db, deps.secrets, owner, {
      slug: SLUG.readOnly,
      bucket: 'notes',
      mcpEnabled: true,
    });
    await insertBucket(db, deps.secrets, owner, { slug: SLUG.off, bucket: 'archive' });
    await insertBucket(db, deps.secrets, other, {
      slug: SLUG.theirs,
      bucket: 'theirs',
      mcpEnabled: true,
      mcpWritable: true,
    });
    artifacts = deps.backend.bucket('artifacts');

    const app = createApp({
      db,
      auth: auth,
      limiter: createRateLimiter(),
      storage: deps.storage,
      mover: deps.mover,
      secrets: deps.secrets,
      fetch: deps.fetch,
    });
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('expected the test server to listen on a TCP port');
    }
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeTestDb(db);
  });

  it('keeps its limits in step with each other', () => {
    // The body cap sits above the largest inline upload, so the tool refuses it and says what to do instead.
    expect(HTTP_DEFAULTS.mcpBodyLimitBytes).toBeGreaterThan(MCP_DEFAULTS.inlineUploadBytes);
    // A presigned PUT stops working before the sweeper drops its row, so nothing arrives at a key after its sweep.
    expect(MCP_DEFAULTS.uploadUrlTtlMinutes).toBeLessThan(UPLOAD_DEFAULTS.pendingTtlMinutes);
  });

  describe('refuses', () => {
    it.each([
      ['no key', {}],
      ['a key nobody made', { authorization: 'Bearer s3a_notarealkeyatall' }],
      ['an owner’s key as x-api-key, which is no longer read', { 'x-api-key': ownerKey }],
    ])('a request with %s', async (_name, headers) => {
      const response = await post(SLUG.writable, headers);
      expect(response.status).toBe(HttpStatus.Unauthorized);
      expect((await response.json()).error.message).toMatch(/API key/);
    });

    it('a session, as a bearer token or a cookie', async () => {
      const token = await createSessionToken(auth, owner);
      expect((await post(SLUG.writable, { authorization: `Bearer ${token}` })).status).toBe(HttpStatus.Unauthorized);
      const cookie = `better-auth.session_token=${token}`;
      expect((await post(SLUG.writable, { cookie })).status).toBe(HttpStatus.Unauthorized);
    });

    it('a request with no key on an instance open to being set up', async () => {
      vi.stubEnv('OPEN_SETUP', 'true');
      expect((await post(SLUG.writable, {})).status).toBe(HttpStatus.Unauthorized);
    });

    it('a key once it is revoked', async () => {
      const made = await auth.api.createApiKey({ body: { userId: owner, name: 'gone', rateLimitEnabled: false } });
      expect(await toolNames(SLUG.writable, { authorization: `Bearer ${made.key}` })).toContain('list_documents');
      // What revokeApiKey does: the row is the key.
      await db.delete(apikeys).where(eq(apikeys.id, made.id));
      expect((await post(SLUG.writable, { authorization: `Bearer ${made.key}` })).status).toBe(HttpStatus.Unauthorized);
    });

    it('an unknown slug, a bucket with MCP off and someone else’s bucket, all with the same 404', async () => {
      const answers = await Promise.all(
        ['no-such-bucket', SLUG.off, SLUG.theirs].map(async (slug) => {
          const response = await post(slug, { authorization: `Bearer ${ownerKey}` });
          return { status: response.status, body: await response.json() };
        }),
      );
      expect(answers.map((answer) => answer.status)).toEqual([404, 404, 404]);
      expect(new Set(answers.map((answer) => JSON.stringify(answer.body))).size).toBe(1);
      // The same bucket answers its own owner's key.
      expect(await toolNames(SLUG.theirs, { authorization: `Bearer ${otherKey}` })).toContain('list_documents');
    });

    it('a bucket outside the key’s limit, with the 404 an unknown slug gets', async () => {
      const { key } = await auth.api.createApiKey({
        body: { userId: owner, name: 'limited', rateLimitEnabled: false, permissions: { bucket: [readOnlyId] } },
      });
      const headers = { authorization: `Bearer ${key}` };
      expect(await toolNames(SLUG.readOnly, headers)).toContain('list_documents');
      const outside = await post(SLUG.writable, headers);
      const unknown = await post('no-such-bucket', headers);
      expect(outside.status).toBe(HttpStatus.NotFound);
      expect(await outside.json()).toEqual(await unknown.json());
      // The limit narrows the owner's buckets. It never opens one with MCP off, or someone else's.
      expect((await post(SLUG.off, headers)).status).toBe(HttpStatus.NotFound);
      expect((await post(SLUG.theirs, headers)).status).toBe(HttpStatus.NotFound);
    });

    it('someone else’s bucket, even to a key whose stored limit names it', async () => {
      const [theirs] = await db.select().from(buckets).where(eq(buckets.slug, SLUG.theirs));
      const { key } = await auth.api.createApiKey({
        body: { userId: owner, name: 'forged', rateLimitEnabled: false, permissions: { bucket: [theirs.id] } },
      });
      expect((await post(SLUG.theirs, { authorization: `Bearer ${key}` })).status).toBe(HttpStatus.NotFound);
    });

    it.each([
      ['names no bucket', '{"bucket":[]}'],
      ['names only a deleted bucket', '{"bucket":["7b1f0a6e-5d33-4f1b-8e27-0a9b8c7d6e5f"]}'],
      ['is not JSON', '{"bucket":'],
      ['is empty text', ''],
      ['is JSON null', 'null'],
      ['names another resource', '{"files":["read"]}'],
    ])('every bucket when the stored limit %s', async (_name, permissions) => {
      const made = await auth.api.createApiKey({ body: { userId: owner, name: 'odd', rateLimitEnabled: false } });
      await db.update(apikeys).set({ permissions }).where(eq(apikeys.id, made.id));
      const response = await post(SLUG.writable, { authorization: `Bearer ${made.key}` });
      expect(response.status).toBe(HttpStatus.NotFound);
    });

    it('a body past the cap, as JSON-RPC', async () => {
      const response = await post(
        SLUG.writable,
        { authorization: `Bearer ${ownerKey}` },
        'x'.repeat(HTTP_DEFAULTS.mcpBodyLimitBytes + 1),
      );
      expect(response.status).toBe(HttpStatus.PayloadTooLarge);
      expect((await response.json()).error.message).toMatch(/create_upload/);
    });
  });

  it('offers the write tools only on a writable bucket', async () => {
    const writable = await connect(SLUG.writable, { authorization: `Bearer ${ownerKey}` });
    const { tools } = await writable.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'complete_upload',
      'create_share_link',
      'create_upload',
      'get_document',
      'list_documents',
      'list_tags',
      'list_versions',
      'tag_document',
      'update_document',
      'upload_document',
    ]);
    for (const name of ['upload_document', 'complete_upload', 'create_share_link']) {
      expect(tools.find((tool) => tool.name === name)?.description).toContain('shareLink.url');
    }
    expect(writable.getInstructions()).toContain('upload_document');

    const readOnly = await connect(SLUG.readOnly);
    expect((await readOnly.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
      'get_document',
      'list_documents',
      'list_tags',
      'list_versions',
    ]);
    expect(readOnly.getInstructions()).toContain('read-only');
  });

  describe('reading', () => {
    let older: { id: string };
    let newer: { id: string };
    let elsewhere: { id: string };
    let pending: { id: string };

    beforeAll(async () => {
      older = await document(readOnlyId, 'notes', {
        filename: 'Plumbing invoice.pdf',
        contentType: 'application/pdf',
        createdAt: new Date('2026-11-01T00:00:00Z'),
      });
      newer = await document(
        readOnlyId,
        'notes',
        {
          filename: 'Field notes.md',
          contentType: 'text/markdown',
          createdAt: new Date('2026-11-02T00:00:00Z'),
        },
        '# Field notes\n\nAll well.',
      );
      pending = await document(readOnlyId, 'notes', { filename: 'Half.txt', status: DocumentStatus.PendingUpload });
      elsewhere = await document(writableId, 'artifacts', { filename: 'Elsewhere.txt' });
    });

    it('lists the bucket’s ready documents only, newest first', async () => {
      const client = await connect(SLUG.readOnly);
      const { documents: listed, nextCursor } = await ok(client, 'list_documents');
      expect((listed as { id: string }[]).map((row) => row.id)).toEqual([newer.id, older.id]);
      expect(nextCursor).toBeNull();
      expect(listed).toContainEqual(
        expect.objectContaining({ filename: 'Field notes.md', contentType: 'text/markdown' }),
      );
    });

    it('answers the live version’s number with every document', async () => {
      const updated = await document(readOnlyId, 'notes', { filename: 'Updated.txt' });
      const { objectKey } = await insertLiveVersion(db, updated);
      deps.backend.bucket('notes').objects.set(objectKey, { body: Buffer.from('again'), contentType: 'text/plain' });
      try {
        const client = await connect(SLUG.readOnly);
        const { documents: listed } = await ok(client, 'list_documents');
        const numbers = (listed as { id: string; liveVersion: number }[]).map((row) => [row.id, row.liveVersion]);
        expect(new Map(numbers as [string, number][])).toEqual(
          new Map([
            [updated.id, 2],
            [newer.id, 1],
            [older.id, 1],
          ]),
        );
        const read = await ok(client, 'get_document', { id: updated.id });
        expect(read.document).toMatchObject({ id: updated.id, liveVersion: 2 });
      } finally {
        await db.delete(documents).where(eq(documents.id, updated.id));
      }
    });

    describe('a document with versions', () => {
      let updated: Document;

      /** Its version 1 is a text, its live version 2 a web page and its version 3 a PDF. */
      beforeAll(async () => {
        updated = await document(readOnlyId, 'notes', { filename: 'Updated.txt', contentType: 'text/plain' }, 'before');
        const label = 'The rewrite';
        const second = await insertLiveVersion(db, updated, { contentType: 'text/html', label });
        const createdBy = DocumentVersionCreator.Mcp;
        const third = await insertLiveVersion(db, updated, { contentType: 'application/pdf', createdBy });
        await makeVersionLive(db, { ...updated, liveVersionId: third.id }, second.id);
        const { objects } = deps.backend.bucket('notes');
        objects.set(second.objectKey, { body: Buffer.from('after'), contentType: second.contentType });
        objects.set(third.objectKey, { body: Buffer.from('later'), contentType: third.contentType });
      });

      afterAll(async () => {
        await db.delete(documents).where(eq(documents.id, updated.id));
      });

      it('lists its versions, newest first, and which is live', async () => {
        const client = await connect(SLUG.readOnly);

        const answer = await ok(client, 'list_versions', { id: updated.id });

        const createdAt = expect.any(String);
        const { size } = updated;
        expect(answer).toEqual({
          liveVersion: 2,
          versions: [
            { number: 3, label: null, createdBy: 'mcp', createdAt, contentType: 'application/pdf', size, sha256: null },
            {
              number: 2,
              label: 'The rewrite',
              createdBy: 'owner',
              createdAt,
              contentType: 'text/html',
              size,
              sha256: null,
            },
            { number: 1, label: null, createdBy: 'owner', createdAt, contentType: 'text/plain', size, sha256: null },
          ],
          nextCursor: null,
        });
      });

      it('pages through its versions with a cursor', async () => {
        const client = await connect(SLUG.readOnly);

        const newest = await ok(client, 'list_versions', { id: updated.id, limit: 2 });
        const rest = await ok(client, 'list_versions', { id: updated.id, limit: 2, cursor: newest.nextCursor });

        expect(newest).toMatchObject({ versions: [{ number: 3 }, { number: 2 }], nextCursor: 2 });
        expect(rest).toMatchObject({ versions: [{ number: 1 }], nextCursor: null });
      });

      it('reads an earlier version, saying it is not the live one', async () => {
        const client = await connect(SLUG.readOnly);

        const { data, more } = await call(client, 'get_document', { id: updated.id, version: 1 });

        expect(data).toMatchObject({
          document: { id: updated.id, version: 1, contentType: 'text/plain' },
          note: expect.stringContaining('not the live version'),
        });
        expect(data.document).not.toHaveProperty('liveVersion');
        expect(more).toEqual([{ type: 'text', text: 'before' }]);
      });

      it('gives an earlier version’s embedded resource a URI of its own', async () => {
        const client = await connect(SLUG.readOnly);

        const { more } = await call(client, 'get_document', { id: updated.id, version: 3 });

        const uri = `s3a://${SLUG.readOnly}/${updated.id}?version=3`;
        const blob = Buffer.from('later').toString('base64');
        expect(more).toEqual([{ type: 'resource', resource: { uri, mimeType: 'application/pdf', blob } }]);
      });

      it('reads the live version by its number as it does without one', async () => {
        const client = await connect(SLUG.readOnly);

        const named = await call(client, 'get_document', { id: updated.id, version: 2 });

        expect(named).toEqual(await call(client, 'get_document', { id: updated.id }));
        expect(named.data.document).toMatchObject({ liveVersion: 2 });
      });

      it('points at list_versions for a number it does not have', async () => {
        const client = await connect(SLUG.readOnly);

        const answer = await call(client, 'get_document', { id: updated.id, version: 4 });

        expect(answer).toMatchObject({ isError: true, text: NO_SUCH_VERSION });
      });
    });

    it('filters by title and by the start of the type, and pages with a cursor', async () => {
      const client = await connect(SLUG.readOnly);
      const byTitle = await ok(client, 'list_documents', { title: 'INVOICE' });
      expect((byTitle.documents as { id: string }[]).map((row) => row.id)).toEqual([older.id]);
      const byType = await ok(client, 'list_documents', { contentType: 'text/' });
      expect((byType.documents as { id: string }[]).map((row) => row.id)).toEqual([newer.id]);
      // A wildcard is matched as itself.
      expect((await ok(client, 'list_documents', { title: '%' })).documents).toEqual([]);

      const first = await ok(client, 'list_documents', { limit: 1 });
      expect((first.documents as { id: string }[]).map((row) => row.id)).toEqual([newer.id]);
      expect(first.nextCursor).toBe(newer.id);
      const second = await ok(client, 'list_documents', { limit: 1, cursor: first.nextCursor });
      expect((second.documents as { id: string }[]).map((row) => row.id)).toEqual([older.id]);
      expect(second.nextCursor).toBeNull();

      const foreign = await call(client, 'list_documents', { cursor: elsewhere.id });
      expect(foreign.isError).toBe(true);
    });

    it('reads text as text and a PDF as an embedded resource', async () => {
      const client = await connect(SLUG.readOnly);
      const text = await call(client, 'get_document', { id: newer.id });
      expect(text.data.document).toMatchObject({ id: newer.id, title: 'Field notes' });
      expect(text.more).toEqual([{ type: 'text', text: '# Field notes\n\nAll well.' }]);

      const pdf = await call(client, 'get_document', { id: older.id });
      expect(pdf.more).toEqual([
        {
          type: 'resource',
          resource: { uri: `s3a://${SLUG.readOnly}/${older.id}`, mimeType: 'application/pdf', blob: 'aGVsbG8=' },
        },
      ]);
    });

    it('gives the details and a note for content past the inline limits or of another type', async () => {
      const big = await document(
        readOnlyId,
        'notes',
        { filename: 'Big.txt' },
        'x'.repeat(MCP_DEFAULTS.inlineTextBytes + 1),
      );
      const zip = await document(readOnlyId, 'notes', { filename: 'Bundle.zip', contentType: 'application/zip' });
      const client = await connect(SLUG.readOnly);
      const large = await call(client, 'get_document', { id: big.id });
      expect(large.more).toEqual([]);
      expect(large.data.note).toMatch(/past the 256 KiB returned inline/);
      const binary = await call(client, 'get_document', { id: zip.id });
      expect(binary.data.note).toMatch(/not returned inline/);
      await db.delete(documents).where(inArray(documents.id, [big.id, zip.id]));
    });

    it.each([
      ['in another bucket', () => elsewhere.id],
      ['still uploading', () => pending.id],
      ['that does not exist', () => crypto.randomUUID()],
      ['that is not an id', () => 'not-a-uuid'],
    ])('answers the same for a document %s', async (_name, id) => {
      const client = await connect(SLUG.readOnly);
      const refusal = { isError: true, text: NO_SUCH_DOCUMENT };
      expect(await call(client, 'get_document', { id: id() })).toMatchObject(refusal);
      expect(await call(client, 'get_document', { id: id(), version: 1 })).toMatchObject(refusal);
      expect(await call(client, 'list_versions', { id: id() })).toMatchObject(refusal);
    });

    it('sees MCP switched off on the very next call', async () => {
      const client = await connect(SLUG.readOnly);
      await ok(client, 'list_documents');
      await db.update(buckets).set({ mcpEnabled: false }).where(eq(buckets.id, readOnlyId));
      try {
        await expect(client.callTool({ name: 'list_documents', arguments: {} })).rejects.toThrow(
          /No bucket is shared over MCP/,
        );
      } finally {
        await db.update(buckets).set({ mcpEnabled: true }).where(eq(buckets.id, readOnlyId));
      }
    });
  });

  describe('writing', () => {
    it('refuses every write tool on a read-only bucket', async () => {
      const client = await connect(SLUG.readOnly);
      const before = await db.select().from(documents).where(eq(documents.bucketId, readOnlyId));
      for (const name of WRITE_TOOLS) {
        // A tool the server doesn't offer is a protocol error in SDK 2, not a failed result.
        const answer = client.callTool({
          name,
          arguments: { filename: 'x.md', contentType: 'text/markdown', text: 'x' },
        });
        await expect(answer).rejects.toMatchObject({
          code: INVALID_PARAMS,
          message: expect.stringContaining('not found'),
        });
      }
      expect(await db.select().from(documents).where(eq(documents.bucketId, readOnlyId))).toEqual(before);
    });

    it('refuses writes from the next call once the bucket is made read-only', async () => {
      const client = await connect(SLUG.writable);
      await db.update(buckets).set({ mcpWritable: false }).where(eq(buckets.id, writableId));
      try {
        const answer = client.callTool({
          name: 'upload_document',
          arguments: { filename: 'x.md', contentType: 'text/markdown', text: 'x' },
        });
        await expect(answer).rejects.toMatchObject({ code: INVALID_PARAMS });
      } finally {
        await db.update(buckets).set({ mcpWritable: true }).where(eq(buckets.id, writableId));
      }
      expect(BUCKET_READ_ONLY).toMatch(/read-only/);
    });

    it('uploads text and shares it in one call, as UTF-8 and as asked', async () => {
      const client = await connect(SLUG.writable);
      const text = '# Report\n\nCafé, naïve, 😀\n';
      const result = await ok(client, 'upload_document', {
        filename: 'Report.md',
        contentType: 'text/markdown',
        text,
        share: { permission: 'view', expiresInHours: 2, label: 'for Sam' },
      });
      const document = result.document as { id: string; sha256: string; size: number; contentType: string };
      const bytes = Buffer.from(text, 'utf8');
      expect(document).toMatchObject({
        size: bytes.length,
        contentType: 'text/markdown; charset=utf-8',
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
      const link = result.shareLink as ShareLinkResult;
      expect(link).toMatchObject({ permission: 'view', label: 'for Sam' });
      expect(new Date(link.expiresAt).getTime() - Date.now()).toBeGreaterThan(MS_PER_SECOND * SECONDS_PER_MINUTE * 119);

      const opened = await deps.fetch(link.url);
      expect(Buffer.from(await opened.arrayBuffer()).equals(bytes)).toBe(true);
      expect(opened.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
      expect(opened.headers.get('content-disposition')).toMatch(/^inline; filename="Report.md"/);

      const [row] = await db.select().from(shareLinks).where(eq(shareLinks.documentId, document.id));
      expect(row.createdBy).toBe(ShareLinkCreator.Mcp);
      const [stored] = await db.select().from(documents).where(eq(documents.id, document.id));
      expect(stored).toMatchObject({ status: DocumentStatus.Ready, bucketId: writableId });
    });

    it('takes what a share leaves out from the owner’s settings', async () => {
      await db
        .update(appSettings)
        .set({ defaultLinkPermission: 'download', defaultLinkExpiryHours: 5 })
        .where(eq(appSettings.userId, owner));
      const client = await connect(SLUG.writable);
      const result = await ok(client, 'upload_document', {
        filename: 'data.csv',
        contentType: 'text/csv; charset=utf-8',
        text: 'a,b\n1,2\n',
        share: {},
      });
      const link = result.shareLink as ShareLinkResult;
      expect(link.permission).toBe('download');
      const hours = (new Date(link.expiresAt).getTime() - Date.now()) / (MS_PER_SECOND * SECONDS_PER_MINUTE * 60);
      expect(Math.round(hours)).toBe(5);
      const opened = await deps.fetch(link.url);
      expect(opened.headers.get('content-type')).toBe('text/csv; charset=utf-8');
      expect(opened.headers.get('content-disposition')).toMatch(/^attachment; filename="data.csv"/);
    });

    it('uploads without a link when no share is asked for', async () => {
      const client = await connect(SLUG.writable);
      const result = await ok(client, 'upload_document', {
        filename: 'n.json',
        contentType: 'application/json',
        text: '{}',
      });
      expect(result.shareLink).toBeUndefined();
      const document = result.document as { id: string; contentType: string };
      expect(document.contentType).toBe('application/json; charset=utf-8');
      expect(await expectLiveVersionCopied(db, document.id)).toMatchObject([{ number: 1, createdBy: 'mcp' }]);
    });

    it('refuses text past the inline limit, and an expiry past seven days, storing nothing', async () => {
      const client = await connect(SLUG.writable);
      const before = artifacts.objects.size;
      const large = await call(client, 'upload_document', {
        filename: 'big.txt',
        contentType: 'text/plain',
        text: 'x'.repeat(MCP_DEFAULTS.inlineUploadBytes + 1),
      });
      expect(large).toMatchObject({ isError: true, text: expect.stringContaining('create_upload') });
      const tooLong = await call(client, 'upload_document', {
        filename: 'a.txt',
        contentType: 'text/plain',
        text: 'a',
        share: { expiresInHours: 169 },
      });
      expect(tooLong.isError).toBe(true);
      const empty = await call(client, 'upload_document', { filename: 'e.txt', contentType: 'text/plain', text: '' });
      expect(empty).toMatchObject({ isError: true, text: 'The file is empty.' });
      expect(artifacts.objects.size).toBe(before);
    });

    it('takes a file through create_upload, a PUT and complete_upload, then shares it', async () => {
      const client = await connect(SLUG.writable);
      const bytes = Buffer.from(Array.from({ length: 3000 }, (_, index) => index % 256));
      const started = await ok(client, 'create_upload', {
        filename: 'chart.png',
        contentType: 'image/png',
        size: bytes.length,
      });
      expect(started).toMatchObject({ headers: { 'Content-Type': 'image/png' } });
      expect(started.curl).toBe(
        `curl --fail-with-body -T ${FILE_PLACEHOLDER} -H 'Content-Type: image/png' '${started.uploadUrl}'`,
      );
      const minutes =
        (new Date(String(started.expiresAt)).getTime() - Date.now()) / (MS_PER_SECOND * SECONDS_PER_MINUTE);
      expect(Math.round(minutes)).toBe(MCP_DEFAULTS.uploadUrlTtlMinutes);
      const [pendingRow] = await db
        .select()
        .from(documents)
        .where(eq(documents.id, String(started.id)));
      expect(pendingRow.status).toBe(DocumentStatus.PendingUpload);

      // Not before the file is there.
      const early = await call(client, 'complete_upload', { id: started.id });
      expect(early).toMatchObject({ isError: true, text: expect.stringContaining('Nothing has arrived') });

      // A PUT that does not send what was signed is refused by the bucket.
      const wrong = await deps.fetch(String(started.uploadUrl), {
        method: 'PUT',
        headers: { 'Content-Type': 'image/jpeg' },
        body: bytes,
      });
      expect(wrong.status).toBe(HttpStatus.Forbidden);
      const put = await deps.fetch(String(started.uploadUrl), {
        method: 'PUT',
        headers: started.headers as Record<string, string>,
        body: bytes,
      });
      expect(put.status).toBe(HttpStatus.Ok);

      const done = await ok(client, 'complete_upload', {
        id: started.id,
        share: { permission: 'download' },
      });
      expect(done.document).toMatchObject({
        id: started.id,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
      const link = done.shareLink as ShareLinkResult;
      const opened = await deps.fetch(link.url);
      expect(Buffer.from(await opened.arrayBuffer()).equals(bytes)).toBe(true);
      expect(opened.headers.get('content-disposition')).toMatch(/^attachment; filename="chart.png"/);

      expect(await expectLiveVersionCopied(db, String(started.id))).toMatchObject([{ number: 1, createdBy: 'mcp' }]);

      // Again: the same document, nothing changed.
      const again = await ok(client, 'complete_upload', { id: started.id });
      expect(again.document).toEqual(done.document);
      expect(again.shareLink).toBeUndefined();
    });

    it('refuses a file whose size does not match, and removes it', async () => {
      const client = await connect(SLUG.writable);
      const started = await ok(client, 'create_upload', {
        filename: 'a.bin',
        contentType: 'application/octet-stream',
        size: 10,
      });
      const [row] = await db
        .select()
        .from(documents)
        .where(eq(documents.id, String(started.id)));
      // As a service that does not check the signed length would store it.
      artifacts.objects.set(row.objectKey, { body: Buffer.from('eleven byte'), contentType: row.contentType });
      const result = await call(client, 'complete_upload', { id: started.id });
      expect(result).toMatchObject({ isError: true, text: expect.stringContaining('holds 11 bytes') });
      expect(artifacts.objects.has(row.objectKey)).toBe(false);
      expect(await db.select().from(documents).where(eq(documents.id, row.id))).toEqual([]);
    });

    it('refuses a file past the owner’s upload limit or a single PUT', async () => {
      const client = await connect(SLUG.writable);
      const [settings] = await db.select().from(appSettings).where(eq(appSettings.userId, owner));
      const overLimit = await call(client, 'create_upload', {
        filename: 'big.bin',
        contentType: 'application/octet-stream',
        size: settings.maxUploadBytes + 1,
      });
      expect(overLimit).toMatchObject({ isError: true, text: expect.stringContaining('upload limit') });
      await db
        .update(appSettings)
        .set({ maxUploadBytes: UPLOAD_DEFAULTS.maxUploadBytes })
        .where(eq(appSettings.userId, owner));
      const overPut = await call(client, 'create_upload', {
        filename: 'huge.bin',
        contentType: 'application/octet-stream',
        size: MCP_DEFAULTS.maxPresignedPutBytes + 1,
      });
      expect(overPut).toMatchObject({ isError: true, text: expect.stringContaining('one PUT') });
      await db
        .update(appSettings)
        .set({ maxUploadBytes: settings.maxUploadBytes })
        .where(eq(appSettings.userId, owner));
    });

    it('lets the sweeper drop an upload never completed, and the file that reached its key', async () => {
      const client = await connect(SLUG.writable);
      const started = await ok(client, 'create_upload', { filename: 'left.txt', contentType: 'text/plain', size: 4 });
      const put = await deps.fetch(String(started.uploadUrl), {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain' },
        body: 'left',
      });
      expect(put.status).toBe(HttpStatus.Ok);
      const [row] = await db
        .select()
        .from(documents)
        .where(eq(documents.id, String(started.id)));
      const later = new Date(Date.now() + (UPLOAD_DEFAULTS.pendingTtlMinutes + 1) * SECONDS_PER_MINUTE * MS_PER_SECOND);
      expect(await sweepPendingUploads({ db, storage: deps.storage }, {}, later)).toBeGreaterThanOrEqual(1);
      expect(await db.select().from(documents).where(eq(documents.id, row.id))).toEqual([]);
      expect(artifacts.objects.has(row.objectKey)).toBe(false);
      const result = await call(client, 'complete_upload', { id: row.id });
      expect(result).toMatchObject({ isError: true, text: NO_SUCH_DOCUMENT });
    });

    it('shares a document already there, and nothing outside the bucket', async () => {
      const client = await connect(SLUG.writable);
      const mine = await document(writableId, 'artifacts', { filename: 'Mine.txt' }, 'mine');
      const notes = await document(readOnlyId, 'notes', { filename: 'Elsewhere.txt' }, 'not here');
      const shared = await ok(client, 'create_share_link', { id: mine.id, permission: 'view', label: 'quick look' });
      const link = shared.shareLink as ShareLinkResult;
      expect(await (await deps.fetch(link.url)).text()).toBe('mine');
      expect(await call(client, 'create_share_link', { id: notes.id })).toMatchObject({
        isError: true,
        text: NO_SUCH_DOCUMENT,
      });
      expect(await call(client, 'complete_upload', { id: notes.id })).toMatchObject({
        isError: true,
        text: NO_SUCH_DOCUMENT,
      });
      const links = await db.select().from(shareLinks).where(eq(shareLinks.documentId, notes.id));
      expect(links).toEqual([]);
    });
  });

  describe('updating', () => {
    const page = '<h1>Q3</h1>\n<p>Draft, café</p>\n';
    let client: Client;
    /** The owner's own app, over the same buckets. */
    let app: TestClient;
    let id: string;

    /** Everything stored for the document: its row, its versions, and every key in the bucket. */
    async function snapshot() {
      const [row] = await db.select().from(documents).where(eq(documents.id, id));
      return { row, versions: await listVersions(db, id), keys: [...artifacts.objects.keys()].sort() };
    }

    /** The text the document serves. */
    async function liveText(): Promise<string | undefined> {
      const { row } = await snapshot();
      return artifacts.objects.get(row.objectKey)?.body.toString('utf8');
    }

    beforeEach(async () => {
      client = await connect(SLUG.writable);
      app = createClient(db, owner, deps);
      const uploaded = await ok(client, 'upload_document', {
        filename: 'Page.html',
        contentType: 'text/html',
        text: page,
      });
      expect(uploaded.document).toMatchObject({ liveVersion: 1 });
      id = (uploaded.document as { id: string }).id;
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await db.delete(documents).where(eq(documents.userId, owner));
    });

    it('replaces the whole text as a new live version, which the permanent URL serves', async () => {
      const text = '<h1>Q4</h1>';
      const before = await snapshot();
      const updated = await ok(client, 'update_document', { id, text, baseVersion: 1, label: ' Final ' });
      expect(updated.document).toMatchObject({
        id,
        title: 'Page',
        filename: 'Page.html',
        contentType: 'text/html; charset=utf-8',
        size: text.length,
        sha256: createHash('sha256').update(text).digest('hex'),
        liveVersion: 2,
      });

      const versions = await expectLiveVersionCopied(db, id);
      expect(versions.map(({ number, label, createdBy }) => [number, label, createdBy])).toEqual([
        [1, null, DocumentVersionCreator.Mcp],
        [2, 'Final', DocumentVersionCreator.Mcp],
      ]);
      // The version before it keeps its bytes, which a link signed for it still opens.
      expect(artifacts.objects.get(before.row.objectKey)?.body.toString('utf8')).toBe(page);

      const opened = await fetch(new URL(`/a/${id}`, origin));
      expect(await opened.text()).toBe(text);
      expect((await call(client, 'get_document', { id })).more).toEqual([{ type: 'text', text }]);
    });

    it('edits parts of the text, in order', async () => {
      const edits = [
        { old_str: 'Draft', new_str: 'Final' },
        { old_str: 'Final, café', new_str: 'Final, $& 😀' },
      ];
      const updated = await ok(client, 'update_document', { id, edits, baseVersion: 1 });
      expect(updated.document).toMatchObject({ liveVersion: 2 });
      expect(await liveText()).toBe('<h1>Q3</h1>\n<p>Final, $& 😀</p>\n');
    });

    it.each([
      ['a missing old_str', { edits: [{ old_str: 'Q9', new_str: 'x' }] }, /Edit 1 of 1: .* not found/],
      [
        'a repeated old_str after a good edit',
        {
          edits: [
            { old_str: 'Q3', new_str: 'Q4' },
            { old_str: 'h1', new_str: 'h2' },
          ],
        },
        /Edit 2 of 2: .* found 2 times/,
      ],
      ['both text and edits', { text: 'x', edits: [{ old_str: 'Q3', new_str: 'x' }] }, /either `text`/],
      ['neither text nor edits', {}, /either `text`/],
      ['no edits', { edits: [] }, /edits/],
      ['an empty old_str', { edits: [{ old_str: '', new_str: 'x' }] }, /old_str/],
      ['empty text', { text: '' }, /empty/],
      ['text past the inline limit', { text: 'x'.repeat(MCP_DEFAULTS.inlineUploadBytes + 1) }, /takes at most/],
      ['no baseVersion', { text: 'x', baseVersion: undefined }, /baseVersion/],
    ])('refuses %s, changing nothing', async (_name, args, message) => {
      const before = await snapshot();
      const answer = await call(client, 'update_document', { id, baseVersion: 1, ...args });
      expect(answer).toMatchObject({ isError: true, text: expect.stringMatching(message) });
      expect(await snapshot()).toEqual(before);
    });

    it('refuses text past the owner’s upload limit', async () => {
      const before = await snapshot();
      await db.update(appSettings).set({ maxUploadBytes: 10 }).where(eq(appSettings.userId, owner));
      try {
        const answer = await call(client, 'update_document', { id, text: 'x'.repeat(11), baseVersion: 1 });
        expect(answer).toMatchObject({ isError: true, text: expect.stringMatching(/upload limit/) });
      } finally {
        const { maxUploadBytes } = APP_SETTINGS_DEFAULTS;
        await db.update(appSettings).set({ maxUploadBytes }).where(eq(appSettings.userId, owner));
      }
      expect(await snapshot()).toEqual(before);
    });

    it.each([
      ['an image', { filename: 'a.png', contentType: 'image/png' }, 'hello', { text: 'x' }, /changes text only/],
      [
        'text of another charset',
        { filename: 'a.txt', contentType: 'text/plain; charset=iso-8859-1' },
        'hello',
        { text: 'x' },
        /writes UTF-8 only/,
      ],
      [
        'edits to bytes that are not UTF-8',
        { filename: 'b.txt' },
        Buffer.from([0x63, 0xe9]),
        { edits: [{ old_str: 'c', new_str: 'k' }] },
        /not UTF-8/,
      ],
    ])('refuses %s', async (_name, values, body, args, message) => {
      const refused = await document(writableId, 'artifacts', values, body);

      const answer = await call(client, 'update_document', { id: refused.id, baseVersion: 1, ...args });

      expect(answer).toMatchObject({ isError: true, text: expect.stringMatching(message) });
      expect(await listVersions(db, refused.id)).toHaveLength(1);
    });

    it('answers a document in another bucket as a missing one', async () => {
      const notes = await document(readOnlyId, 'notes', { filename: 'Notes.txt' });

      const answer = await call(client, 'update_document', { id: notes.id, text: 'x', baseVersion: 1 });

      expect(answer).toMatchObject({ isError: true, text: NO_SUCH_DOCUMENT });
    });

    it('leaves the live version alone when the bucket refuses the PUT', async () => {
      const before = await snapshot();
      artifacts.failures.upload = 'AccessDenied';
      try {
        const answer = await call(client, 'update_document', { id, text: 'x', baseVersion: 1 });
        const text = expect.stringMatching(/nothing was changed \(AccessDenied\)/);
        expect(answer).toMatchObject({ isError: true, text });
      } finally {
        delete artifacts.failures.upload;
      }
      expect(await snapshot()).toEqual(before);
    });

    it('answers a stale base with CONFLICT and the live text to merge into', async () => {
      await ok(client, 'update_document', { id, text: 'theirs', baseVersion: 1 });
      const before = await snapshot();
      const stale = await call(client, 'update_document', { id, text: 'mine', baseVersion: 1 });
      expect(stale.isError).toBe(true);
      expect(JSON.parse(stale.text)).toMatchObject({
        code: ErrorCode.Conflict,
        message: expect.stringContaining('baseVersion 2'),
        document: { id, liveVersion: 2 },
      });
      expect(stale.more).toEqual([{ type: 'text', text: 'theirs' }]);
      expect(await snapshot()).toEqual(before);
    });

    it('refuses an update made from a version the owner has gone back from', async () => {
      await ok(client, 'update_document', { id, text: 'rewritten', baseVersion: 1 });
      const [first] = (await snapshot()).versions;
      await app.expectOk('mutation ($id: UUID!) { setLiveVersion(id: $id) { id } }', { id: first.id });
      const before = await snapshot();

      const stale = await call(client, 'update_document', { id, text: 'more', baseVersion: 2 });

      expect(JSON.parse(stale.text)).toMatchObject({ code: ErrorCode.Conflict, document: { id, liveVersion: 1 } });
      expect(stale.more).toEqual([{ type: 'text', text: page }]);
      expect(await snapshot()).toEqual(before);
    });

    it('answers a stale base with a note when the live text is too large to send', async () => {
      await ok(client, 'update_document', { id, text: 'x'.repeat(MCP_DEFAULTS.inlineTextBytes + 1), baseVersion: 1 });
      const stale = await call(client, 'update_document', { id, text: 'mine', baseVersion: 1 });
      expect(JSON.parse(stale.text)).toMatchObject({
        code: ErrorCode.Conflict,
        document: { liveVersion: 2 },
        note: expect.stringMatching(/past the 256 KiB/),
      });
      expect(stale.more).toEqual([]);
    });

    it('lets one of two racing updates win, and gives the other the winner’s text', async () => {
      const { upload } = artifacts;
      const winner = await connect(SLUG.writable);
      // The second update runs whole while the first one's bytes are on their way.
      const spy = vi.spyOn(artifacts, 'upload').mockImplementationOnce(async (...args) => {
        await upload(...args);
        await ok(winner, 'update_document', { id, text: 'winner', baseVersion: 1 });
      });
      const lost = await call(client, 'update_document', { id, text: 'loser', baseVersion: 1 });
      spy.mockRestore();

      expect(lost.isError).toBe(true);
      expect(JSON.parse(lost.text)).toMatchObject({ code: ErrorCode.Conflict });
      expect(lost.more).toEqual([{ type: 'text', text: 'winner' }]);
      expect(await liveText()).toBe('winner');
      const versions = await expectLiveVersionCopied(db, id);
      expect(versions).toHaveLength(2);
      const stored = [...artifacts.objects.values()].map(({ body }) => body.toString('utf8'));
      expect(stored).not.toContain('loser');

      const [, live] = versions;
      await ok(client, 'update_document', { id, text: 'merged', baseVersion: live.number });
      expect(await liveText()).toBe('merged');
    });

    it('removes what it stored when the document is deleted meanwhile', async () => {
      const { upload } = artifacts;
      const spy = vi.spyOn(artifacts, 'upload').mockImplementationOnce(async (...args) => {
        await upload(...args);
        await db.delete(documents).where(eq(documents.id, id));
      });
      const { keys } = await snapshot();
      const answer = await call(client, 'update_document', { id, text: 'late', baseVersion: 1 });
      spy.mockRestore();
      expect(answer).toMatchObject({ isError: true, text: NO_SUCH_DOCUMENT });
      expect([...artifacts.objects.keys()].sort()).toEqual(keys);
    });

    it('goes live when the document is re-keyed before its bytes arrive', async () => {
      const { upload } = artifacts;
      const { row } = await snapshot();
      vi.spyOn(artifacts, 'upload').mockImplementationOnce(async (...args) => {
        await app.expectOk(REKEY, { id });
        await upload(...args);
      });

      await ok(client, 'update_document', { id, text: 'after the re-key', baseVersion: 1 });

      expect(await liveText()).toBe('after the re-key');
      expect(artifacts.objects.has(row.objectKey)).toBe(false);
      await expectLiveVersionCopied(db, id);
    });

    it('leaves nothing of a losing update whose version was re-keyed', async () => {
      const { upload } = artifacts;
      vi.spyOn(artifacts, 'upload').mockImplementationOnce(async (...args) => {
        await upload(...args);
        await ok(client, 'update_document', { id, text: 'winner', baseVersion: 1 });
        await app.expectOk(REKEY, { id });
      });

      const lost = await call(client, 'update_document', { id, text: 'loser', baseVersion: 1 });

      expect(JSON.parse(lost.text)).toMatchObject({ code: ErrorCode.Conflict });
      const versions = await listVersions(db, id);
      expect(versions).toHaveLength(2);
      const stored = [...artifacts.objects.values()].map(({ body }) => body.toString('utf8'));
      expect(stored).not.toContain('loser');
    });

    it('leaves nothing behind when it goes live while the document is being deleted', async () => {
      const { delete: remove } = artifacts;
      const { row, keys } = await snapshot();
      vi.spyOn(artifacts, 'delete').mockImplementationOnce(async (asked) => {
        await ok(client, 'update_document', { id, text: 'too late', baseVersion: 1 });
        await remove(asked);
      });

      expect(await app.expectOk(DELETE, { id })).toEqual({ deleteDocument: true });

      expect(await listVersions(db, id)).toEqual([]);
      expect([...artifacts.objects.keys()].sort()).toEqual(keys.filter((key) => key !== row.objectKey));
    });

    it('leaves nothing behind when it is re-keyed while the document is being deleted', async () => {
      const { delete: remove } = artifacts;
      const { row, keys } = await snapshot();
      vi.spyOn(artifacts, 'delete').mockImplementationOnce(async (asked) => {
        await app.expectOk(REKEY, { id });
        await remove(asked);
      });

      expect(await app.expectOk(DELETE, { id })).toEqual({ deleteDocument: true });

      expect(await listVersions(db, id)).toEqual([]);
      expect([...artifacts.objects.keys()].sort()).toEqual(keys.filter((key) => key !== row.objectKey));
    });

    it('counts what an earlier pass deleted when the bucket refuses a version that went live meanwhile', async () => {
      const { delete: remove } = artifacts;
      vi.spyOn(artifacts, 'delete')
        .mockImplementationOnce(async (asked) => {
          await ok(client, 'update_document', { id, text: 'still here', baseVersion: 1 });
          await remove(asked);
        })
        .mockRejectedValueOnce(Object.assign(new Error('refused'), { name: 'SlowDown' }));

      const { code, message } = await app.expectError(DELETE, { id });

      expect(code).toBe(ErrorCode.StorageError);
      expect(message).toMatch(/SlowDown.*Only 1 of its older versions/);
      expect(await liveText()).toBe('still here');
    });
  });

  describe('tags', () => {
    /**
     * Tags a document straight through Drizzle, making the owner's tags it names.
     *
     * @param documentId - The document.
     * @param names - Its tags.
     */
    async function tagDirectly(documentId: string, names: readonly string[]) {
      for (const name of names) {
        const [tag] = await db
          .insert(tags)
          .values({ userId: owner, name, color: '#22c55e' })
          .onConflictDoNothing()
          .returning();
        const [found] = tag === undefined ? await db.select().from(tags).where(eq(tags.name, name)) : [tag];
        await db.insert(documentTags).values({ documentId, tagId: found.id, userId: owner });
      }
    }

    /** The names a listed document answers with, by id. */
    const tagsOf = (listed: unknown) =>
      new Map((listed as { id: string; tags: string[] }[]).map((row) => [row.id, row.tags]));

    it('uploads text with tags, reusing a tag of the name in any case and making the rest', async () => {
      const [existing] = await db.insert(tags).values({ userId: owner, name: 'Reports', color: '#3b82f6' }).returning();
      const client = await connect(SLUG.writable);
      const result = await ok(client, 'upload_document', {
        filename: 'Weekly.md',
        contentType: 'text/markdown',
        text: '# Weekly',
        tags: ['reports', ' Q4 ', 'q4'],
      });
      const uploaded = result.document as { id: string; tags: string[] };
      expect(uploaded.tags).toEqual(['Q4', 'Reports']);
      const mine = await db.select().from(tags).where(eq(tags.userId, owner));
      expect(mine.filter((tag) => tag.name.toLowerCase() === 'reports').map((tag) => tag.id)).toEqual([existing.id]);
      expect(mine.map((tag) => tag.name)).toContain('Q4');
      const read = await ok(client, 'get_document', { id: uploaded.id });
      expect((read.document as { tags: string[] }).tags).toEqual(['Q4', 'Reports']);
    });

    it('refuses a bad tag name before storing anything', async () => {
      const client = await connect(SLUG.writable);
      const objects = artifacts.objects.size;
      const result = await call(client, 'upload_document', {
        filename: 'Untagged.md',
        contentType: 'text/markdown',
        text: 'x',
        tags: ['   '],
      });
      expect(result).toMatchObject({ isError: true, text: expect.stringContaining('needs a name') });
      expect(artifacts.objects.size).toBe(objects);
      expect(await db.select().from(documents).where(eq(documents.filename, 'Untagged.md'))).toEqual([]);
    });

    it('tags a file started with create_upload, and complete_upload answers them', async () => {
      const client = await connect(SLUG.writable);
      const body = Buffer.from('%PDF-1.4 tagged');
      const started = await ok(client, 'create_upload', {
        filename: 'tagged.pdf',
        contentType: 'application/pdf',
        size: body.length,
        tags: ['Scans'],
      });
      const put = await deps.fetch(String(started.uploadUrl), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/pdf' },
        body,
      });
      expect(put.status).toBe(HttpStatus.Ok);
      const done = await ok(client, 'complete_upload', { id: started.id });
      expect((done.document as { tags: string[] }).tags).toEqual(['Scans']);
    });

    it('lists by tag, any or all, and never a tagged document elsewhere', async () => {
      const client = await connect(SLUG.writable);
      const both = await document(writableId, 'artifacts', { filename: 'both.txt' });
      const oneOnly = await document(writableId, 'artifacts', { filename: 'one.txt' });
      const elsewhere = await document(readOnlyId, 'notes', { filename: 'elsewhere.txt' });
      await tagDirectly(both.id, ['alpha', 'beta']);
      await tagDirectly(oneOnly.id, ['alpha']);
      await tagDirectly(elsewhere.id, ['beta']);

      const any = await ok(client, 'list_documents', { tags: ['ALPHA', 'beta'] });
      const anyTags = tagsOf(any.documents);
      expect([...anyTags.keys()].sort()).toEqual([both.id, oneOnly.id].sort());
      expect(anyTags.get(both.id)).toEqual(['alpha', 'beta']);

      const all = await ok(client, 'list_documents', { tags: ['alpha', 'Beta'], match: 'all' });
      expect([...tagsOf(all.documents).keys()]).toEqual([both.id]);
      const none = await ok(client, 'list_documents', { tags: ['alpha', 'nobody'], match: 'all' });
      expect(none.documents).toEqual([]);
      // Untagged documents answer an empty list rather than leaving the field out.
      const listed = await ok(client, 'list_documents', { title: 'Mine' });
      for (const row of listed.documents as { tags: string[] }[]) {
        expect(row.tags).toEqual(expect.any(Array));
      }
    });

    it('lists the tags used here and unused ones, with counts, and none used only in another bucket', async () => {
      const client = await connect(SLUG.readOnly);
      const here = await document(readOnlyId, 'notes', { filename: 'counted.txt' });
      const pending = await document(readOnlyId, 'notes', {
        filename: 'pending.txt',
        status: DocumentStatus.PendingUpload,
      });
      await tagDirectly(here.id, ['counted-here']);
      await tagDirectly(pending.id, ['counted-here']);
      const away = await document(writableId, 'artifacts', { filename: 'away.txt' });
      await tagDirectly(away.id, ['only-elsewhere', 'counted-here']);
      await db.insert(tags).values({ userId: owner, name: 'unused', color: '#123456' });

      const { tags: listed } = await ok(client, 'list_tags');
      const byName = new Map((listed as { name: string; documents: number }[]).map((tag) => [tag.name, tag]));
      expect(byName.get('counted-here')).toMatchObject({ documents: 1, color: '#22c55e' });
      expect(byName.get('unused')).toMatchObject({ documents: 0 });
      expect(byName.has('only-elsewhere')).toBe(false);
    });

    it('adds and removes tags by name, and touches nothing outside the bucket', async () => {
      const client = await connect(SLUG.writable);
      const mine = await document(writableId, 'artifacts', { filename: 'retag.txt' });
      const notes = await document(readOnlyId, 'notes', { filename: 'not-here.txt' });
      await tagDirectly(mine.id, ['draft']);

      const result = await ok(client, 'tag_document', {
        id: mine.id,
        add: ['Final', 'final'],
        remove: ['DRAFT', 'never'],
      });
      expect((result.document as { tags: string[] }).tags).toEqual(['Final']);
      const both = await call(client, 'tag_document', { id: mine.id, add: ['x'], remove: ['X'] });
      expect(both).toMatchObject({ isError: true, text: expect.stringContaining('added and removed') });

      const elsewhere = await call(client, 'tag_document', { id: notes.id, add: ['Final'] });
      expect(elsewhere).toMatchObject({ isError: true, text: NO_SUCH_DOCUMENT });
      expect(await db.select().from(documentTags).where(eq(documentTags.documentId, notes.id))).toEqual([]);
    });
  });
});
