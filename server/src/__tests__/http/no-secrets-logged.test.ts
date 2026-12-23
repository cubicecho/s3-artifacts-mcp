import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { format } from 'node:util';
import { createSetupGate, type MagicLink } from '@cubicecho/server-kit/auth';
import { createRateLimiter } from '@cubicecho/server-kit/rate-limit';
import { type Client, connectModern } from '@cubicecho/server-kit/testing';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import type { Auth } from '../../auth/better-auth.ts';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus } from '../../core/wire.ts';
import { createApp } from '../../http/app.ts';
import { mcpPath } from '../../mcp/endpoint.ts';
import {
  closeTestDb,
  createSessionToken,
  createTestAuth,
  createTestDb,
  createTestStorageDeps,
  createUser,
  insertBucket,
  resetTestDb,
  TEST_BUCKET_SECRET,
  TEST_SECRET,
  type TestDb,
  type TestStorageDeps,
} from '../helpers.ts';
import {
  CLIENT_SECRET,
  type FakeProvider,
  REGISTRATION_TOKEN,
  SETUP_TOKEN,
  startFakeProvider,
} from '../sso/fake-provider.ts';

// The server never logs, and never puts in an error, a sign-in link, a setup code or token, an API key or a secret.
// Each test runs one flow that handles such a value through the real app over a socket, refusals included, with every
// console method captured, and looks for the value in what was logged and in every GraphQL error answered. Two
// deliberate exceptions are not run here: `server/src/recover.ts` prints the owner's sign-in link to the operator's
// terminal, and `server/src/index.ts` logs the setup code it made up while there is no owner.

const SETUP_CODE = 'a-setup-code-nobody-may-log';
const OWNER = 'owner@example.com';
/** A token the fake provider refuses, so pairing with it fails. */
const REFUSED_SETUP_TOKEN = 'iat-refused-and-secret';
const BUCKET_SECRET = 'a-bucket-secret-nobody-may-log';
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

const SET_UP = 'mutation ($email: String!, $code: String) { setUp(email: $email, code: $code) { token } }';
const PAIR = `
  mutation ($url: String!, $code: String) { pairSso(setupUrl: $url, setupCode: $code) { providers { providerId } } }
`;
const REQUEST_SIGN_IN = 'mutation ($email: String!) { requestSignIn(email: $email) }';
const VERIFY_MAGIC_LINK = 'mutation ($token: String!) { verifyMagicLink(token: $token) { token } }';
const CREATE_SIGN_IN_LINK = 'mutation { createSignInLink { token } }';
const SPEND_SIGN_IN_LINK = 'mutation ($token: String!) { spendSignInLink(token: $token) { token } }';
const CREATE_API_KEY = 'mutation { createApiKey(name: "agent") { key apiKey { id } } }';
const REVOKE_API_KEY = 'mutation ($id: UUID!) { revokeApiKey(id: $id) }';
const CREATE_BUCKET = 'mutation ($input: BucketInput!) { createBucket(input: $input) { id } }';
const TEST_BUCKET = 'mutation ($input: BucketInput!) { testBucket(input: $input) { ok steps { step ok message } } }';
const CREATE_UPLOAD = `
  mutation ($bucketId: UUID!, $size: Float!) {
    createDocumentUpload(bucketId: $bucketId, filename: "notes.txt", contentType: "text/plain", size: $size) {
      document { id }
      uploadPath
    }
  }
`;
const CREATE_SHARE_LINK = `
  mutation ($documentId: UUID!, $expiresInHours: Int) {
    createShareLink(documentId: $documentId, expiresInHours: $expiresInHours) { id url }
  }
`;
const SHARE_LINKS = 'query ($id: UUID!) { document(where: { id: { eq: $id } }) { shareLinks { id url } } }';

/** A RustFS bucket as the settings form sends it. */
const BUCKET_INPUT = {
  name: 'Artifacts',
  provider: 'rustfs',
  endpoint: 'http://rustfs.test:9000',
  bucket: 'artifacts',
  accessKeyId: 's3am',
  secretAccessKey: BUCKET_SECRET,
};

describe('nothing secret is logged, or put in an error', () => {
  let db: TestDb;
  let deps: TestStorageDeps;
  let provider: FakeProvider;
  let auth: Auth;
  let links: MagicLink[];
  let server: Server;
  let origin: string;
  let spies: MockInstance[];
  /** Every GraphQL response body this test received. */
  let answers: unknown[];
  /** Every GraphQL error this test was answered with, message and extensions, as JSON. */
  let errors: string[];
  const clients: Client[] = [];

  /** Everything written to the console since the test began, formatted as the console would print it. */
  function logged(): string {
    return spies.flatMap((spy) => spy.mock.calls.map((args) => format(...args))).join('\n');
  }

  /**
   * Asserts that no value appears in a log line or in an error, nor the signing secret.
   *
   * @param values - What must not appear.
   */
  function expectNowhere(...values: string[]): void {
    const seen = { logged: logged(), errors: errors.join('\n') };
    for (const value of [TEST_SECRET, ...values]) {
      expect(seen, value).toEqual({
        logged: expect.not.stringContaining(value),
        errors: expect.not.stringContaining(value),
      });
    }
  }

  /**
   * Sends one GraphQL operation, keeping its body and its errors.
   *
   * @param query - The operation.
   * @param [variables] - Its variables.
   * @param [token] - A session token for `Authorization: Bearer`.
   * @returns The parsed body.
   */
  // biome-ignore lint/suspicious/noExplicitAny: the caller reads the response's shape
  async function gql(query: string, variables: Record<string, unknown> = {}, token?: string): Promise<any> {
    const response = await fetch(`${origin}/graphql`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json();
    answers.push(body);
    if (body.errors !== undefined) {
      errors.push(JSON.stringify(body.errors));
    }
    return body;
  }

  /**
   * The owner, signed in.
   *
   * @returns Their id and a session token.
   */
  async function signedInOwner(): Promise<{ owner: string; session: string }> {
    const owner = await createUser(db, OWNER);
    return { owner, session: await createSessionToken(auth, owner) };
  }

  /**
   * Sends one raw MCP request, for an answer the route gives before the door.
   *
   * @param slug - The bucket.
   * @param key - The API key.
   * @returns The response.
   */
  function mcpPost(slug: string, key: string): Promise<Response> {
    return fetch(new URL(mcpPath(slug), origin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  }

  beforeAll(async () => {
    db = await createTestDb();
  });

  beforeEach(async () => {
    await resetTestDb(db);
    answers = [];
    errors = [];
    provider = await startFakeProvider();
    // createApp builds the routes before it listens, and APP_URL has to name the port it ends up on, since links and
    // the redirect URI pairing registers are built from it.
    const outer = express();
    server = await new Promise<Server>((resolve) => {
      const listening = outer.listen(0, '127.0.0.1', () => resolve(listening));
    });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.stubEnv('APP_URL', origin);
    ({ auth, links } = createTestAuth(db, {
      setupGate: createSetupGate({ code: SETUP_CODE, open: false, startedAt: new Date() }),
    }));
    deps = createTestStorageDeps(db);
    outer.use(createApp({ db, auth, limiter: createRateLimiter(), ...deps }));
    spies = CONSOLE_METHODS.map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await provider.close();
  });

  afterAll(() => closeTestDb(db));

  it('never shows the setup code, wrong or right', async () => {
    const refused = await gql(SET_UP, { email: OWNER, code: `${SETUP_CODE}-wrong` });
    const accepted = await gql(SET_UP, { email: OWNER, code: SETUP_CODE });

    expect(refused.errors[0].extensions.code).toBe(ErrorCode.Forbidden);
    expect(accepted.data.setUp.token).toEqual(expect.any(String));
    // The setup line is captured, so the spies see what the server logs.
    expect(logged()).toContain('owns this instance now');
    expectNowhere(SETUP_CODE);
  });

  it('never shows the setup token or code it pairs with, nor what the provider answers', async () => {
    const refused = await gql(PAIR, { url: provider.setupUrl(REFUSED_SETUP_TOKEN), code: SETUP_CODE });
    const paired = await gql(PAIR, { url: provider.setupUrl(), code: SETUP_CODE });
    const again = await gql(PAIR, { url: provider.setupUrl(), code: SETUP_CODE });

    expect(refused.errors).toHaveLength(1);
    expect(paired.data.pairSso.providers).toHaveLength(1);
    expect(again.errors).toHaveLength(1);
    expectNowhere(SETUP_TOKEN, REFUSED_SETUP_TOKEN, '#setup=', SETUP_CODE, CLIENT_SECRET, REGISTRATION_TOKEN);
  });

  it('never shows a magic link, used or spent', async () => {
    await createUser(db, OWNER);
    await gql(REQUEST_SIGN_IN, { email: OWNER });
    const [link] = links;

    const verified = await gql(VERIFY_MAGIC_LINK, { token: link.token });
    const spent = await gql(VERIFY_MAGIC_LINK, { token: link.token });

    expect(verified.data.verifyMagicLink.token).toEqual(expect.any(String));
    expect(spent.errors).toHaveLength(1);
    expectNowhere(link.token, link.url);
  });

  it('never shows a sign-in link’s token, used or spent', async () => {
    const { session } = await signedInOwner();
    const created = await gql(CREATE_SIGN_IN_LINK, {}, session);
    const { token } = created.data.createSignInLink;

    const spent = await gql(SPEND_SIGN_IN_LINK, { token });
    const again = await gql(SPEND_SIGN_IN_LINK, { token });

    expect(spent.data.spendSignInLink.token).toEqual(expect.any(String));
    expect(again.errors).toHaveLength(1);
    expectNowhere(token);
  });

  it('never shows an API key, used, refused or revoked', async () => {
    const { owner, session } = await signedInOwner();
    const slug = 'artifacts';
    await insertBucket(db, deps.secrets, owner, { slug, mcpEnabled: true });
    const created = await gql(CREATE_API_KEY, {}, session);
    const { key, apiKey } = created.data.createApiKey;

    const client = await connectModern(
      { fetch: (request) => fetch(request) },
      { url: new URL(mcpPath(slug), origin).href, headers: { authorization: `Bearer ${key}` } },
    );
    clients.push(client);
    const listed = await client.callTool({ name: 'list_documents', arguments: {} });
    const unknownSlug = await mcpPost('nobody-has-this-bucket', key);
    await gql(REVOKE_API_KEY, { id: apiKey.id }, session);
    const revoked = await mcpPost(slug, key);

    expect(listed.isError).not.toBe(true);
    expect(unknownSlug.status).toBe(HttpStatus.NotFound);
    expect(revoked.status).toBe(HttpStatus.Unauthorized);
    expectNowhere(key);
  });

  it('never shows a bucket’s secret, in a test that passes or fails, or in any answer', async () => {
    const { session } = await signedInOwner();

    const created = await gql(CREATE_BUCKET, { input: BUCKET_INPUT }, session);
    const passed = await gql(TEST_BUCKET, { input: BUCKET_INPUT }, session);
    deps.backend.bucket(BUCKET_INPUT.bucket).failures.headBucket = 'AccessDenied';
    const failed = await gql(TEST_BUCKET, { input: BUCKET_INPUT }, session);
    const refused = await gql(CREATE_BUCKET, { input: { ...BUCKET_INPUT, name: 'Again', slug: 'again' } }, session);

    expect(created.data.createBucket.id).toEqual(expect.any(String));
    expect(passed.data.testBucket.ok).toBe(true);
    expect(failed.data.testBucket.ok).toBe(false);
    expect(refused.errors[0].extensions.code).toBe(ErrorCode.BadUserInput);
    expectNowhere(BUCKET_SECRET, TEST_BUCKET_SECRET);
    expect(JSON.stringify(answers)).not.toContain(BUCKET_SECRET);
  });

  it('never logs a share link’s URL, made, refused or read back', async () => {
    const { owner, session } = await signedInOwner();
    const bucketId = await insertBucket(db, deps.secrets, owner);
    const body = 'shared notes';
    const upload = await gql(CREATE_UPLOAD, { bucketId, size: Buffer.byteLength(body) }, session);
    const { document, uploadPath } = upload.data.createDocumentUpload;
    await fetch(`${origin}${uploadPath}`, { method: 'PUT', headers: { authorization: `Bearer ${session}` }, body });

    const created = await gql(CREATE_SHARE_LINK, { documentId: document.id, expiresInHours: 1 }, session);
    const refused = await gql(CREATE_SHARE_LINK, { documentId: document.id, expiresInHours: 0 }, session);
    const read = await gql(SHARE_LINKS, { id: document.id }, session);

    const { url } = created.data.createShareLink;
    expect(refused.errors[0].extensions.code).toBe(ErrorCode.BadUserInput);
    expect(read.data.document.shareLinks).toEqual([{ id: created.data.createShareLink.id, url }]);
    expectNowhere(url, new URL(url).search);
  });
});
