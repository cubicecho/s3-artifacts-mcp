import type { Server } from 'node:http';
import { DocumentStatus, documents } from '@cubicecho/s3-artifacts-mcp-db/schema';
import { createRateLimiter } from '@cubicecho/server-kit/rate-limit';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Auth } from '../../auth/better-auth.ts';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus } from '../../core/wire.ts';
import { createApp } from '../../http/app.ts';
import {
  closeTestDb,
  createSessionToken,
  createTestAuth,
  createTestDb,
  createTestStorageDeps,
  createUser,
  insertBucket,
  type TestDb,
} from '../helpers.ts';

// A key reaches only the MCP endpoints because better-auth's api-key plugin leaves `enableSessionForAPIKeys` off by
// default, so a key makes no session. Nothing in the app sets it or checks it: if a later default or a passed option
// turned it on, a key would act as its owner on /graphql and /api, and only this file would say so.

const CREATE_API_KEY = 'mutation { createApiKey(name: "successor") { key } }';
const CREATE_SIGN_IN_LINK = 'mutation { createSignInLink { token } }';
const LIST_BUCKETS = '{ buckets { id } }';
const CREATE_UPLOAD = `
  mutation ($bucketId: UUID!, $size: Float!) {
    createDocumentUpload(bucketId: $bucketId, filename: "notes.txt", contentType: "text/plain", size: $size) {
      document { id }
      uploadPath
    }
  }
`;
const BODY = 'the owner wrote this';
const OTHER_BODY = 'a key wrote this ...';

describe('a real API key', () => {
  let db: TestDb;
  let auth: Auth;
  let server: Server;
  let origin: string;
  let key: string;
  let session: string;
  let documentId: string;
  let contentPath: string;

  /**
   * Sends one GraphQL operation with a bearer token.
   *
   * @param query - The operation.
   * @param token - What `Authorization: Bearer` carries.
   * @param [variables] - Its variables.
   * @returns The parsed body.
   */
  async function graphql(query: string, token: string, variables: Record<string, unknown> = {}) {
    const response = await fetch(`${origin}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables }),
    });
    return response.json();
  }

  beforeAll(async () => {
    db = await createTestDb();
    auth = createTestAuth(db).auth;
    const deps = createTestStorageDeps(db);
    const owner = await createUser(db, 'owner@example.com');
    const bucketId = await insertBucket(db, deps.secrets, owner, { mcpEnabled: true, mcpWritable: true });
    key = (await auth.api.createApiKey({ body: { userId: owner, name: 'agent', rateLimitEnabled: false } })).key;
    session = await createSessionToken(auth, owner);

    const app = createApp({ db, auth, limiter: createRateLimiter(), ...deps });
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('expected the test server to listen on a TCP port');
    }
    origin = `http://127.0.0.1:${address.port}`;

    // A ready document of the owner's, made the way the app makes one, so the content route has something a key
    // acting as the owner would be served.
    const upload = await graphql(CREATE_UPLOAD, session, { bucketId, size: Buffer.byteLength(BODY) });
    documentId = upload.data.createDocumentUpload.document.id;
    contentPath = upload.data.createDocumentUpload.uploadPath;
    const stored = await fetch(`${origin}${contentPath}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${session}` },
      body: BODY,
    });
    expect(stored.status).toBe(HttpStatus.Ok);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeTestDb(db);
  });

  it.each([
    { name: 'createApiKey', query: CREATE_API_KEY },
    { name: 'createSignInLink', query: CREATE_SIGN_IN_LINK },
    { name: 'a scoped read of buckets', query: LIST_BUCKETS },
  ])('is unauthenticated on /graphql for $name', async ({ query }) => {
    const body = await graphql(query, key);

    expect(body.data ?? null).toBeNull();
    expect(body.errors[0].extensions.code).toBe(ErrorCode.Unauthenticated);
  });

  it('leaves the owner’s session able to make a sign-in link, so the refusal above is the key’s', async () => {
    const body = await graphql(CREATE_SIGN_IN_LINK, session);

    expect(body.errors).toBeUndefined();
    expect(body.data.createSignInLink.token).toEqual(expect.any(String));
  });

  it('is unauthorized to read a document’s content', async () => {
    const response = await fetch(`${origin}${contentPath}`, { headers: { authorization: `Bearer ${key}` } });

    expect(response.status).toBe(HttpStatus.Unauthorized);
  });

  it('is unauthorized to replace a document’s content, which stays as it was', async () => {
    const response = await fetch(`${origin}${contentPath}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${key}` },
      body: OTHER_BODY,
    });

    expect(response.status).toBe(HttpStatus.Unauthorized);
    const [row] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(row).toMatchObject({ status: DocumentStatus.Ready, size: Buffer.byteLength(BODY) });
    const read = await fetch(`${origin}${contentPath}`, { headers: { authorization: `Bearer ${session}` } });
    expect(await read.text()).toBe(BODY);
  });
});
