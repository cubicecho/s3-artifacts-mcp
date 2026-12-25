import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as dbSchema from '@cubicecho/s3-artifacts-mcp-db/schema';
import { createRateLimiter } from '@cubicecho/server-kit/rate-limit';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Auth } from '../../auth/better-auth.ts';
import { OWNER_EXISTS_CODE } from '../../auth/owner.ts';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus } from '../../core/wire.ts';
import { createApp } from '../../http/app.ts';
import { SSO_CALLBACK_PATH, ssoSignInPath } from '../../http/sso.ts';
import {
  closeTestDb,
  createClient,
  createSessionToken,
  createTestAuth,
  createTestDb,
  createTestStorageDeps,
  createUser,
  sessionUserId,
  type TestDb,
} from '../helpers.ts';
import { type FakeProvider, startFakeProvider } from '../sso/fake-provider.ts';

// The whole OIDC sign-in through the real app, against a stand-in provider that
// does what heautou (oidc-provider) does: discovery, a JWKS, a code flow with a
// client secret in a Basic header, PKCE, and a signed id token. The provider is
// paired first, through the app's GraphQL, as an owner would.

const VERIFY = 'mutation ($token: String!) { verifyOneTimeToken(token: $token) { token user { id name } } }';
const CONFIG = '{ authConfig { ssoProviders { providerId name signInPath } } }';
const PAIR = 'mutation ($url: String!) { pairSso(setupUrl: $url) { providers { source } } }';
const PROVIDER_ID = 'heautou';

let db: TestDb;
let provider: FakeProvider;
let auth: Auth;
let appServer: Server;
let appUrl: string;
let staticDir: string;

beforeEach(async () => {
  db = await createTestDb();
  provider = await startFakeProvider();
  // Logged refusals are expected here; keep them out of the run's output.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // With a built client, so a route missing here would be answered by its SPA fallback, not a 404.
  staticDir = await mkdtemp(join(tmpdir(), 's3am-sso-'));
  await writeFile(join(staticDir, 'index.html'), '<!doctype html><title>s3-artifacts-mcp</title>');
  await startApp({ setAppUrl: true });
});

/**
 * Starts the app.
 *
 * @param setAppUrl - Whether APP_URL names the app. Unset, every URL has to come from the request.
 */
async function startApp({ setAppUrl }: { setAppUrl: boolean }): Promise<void> {
  // createApp builds the routes before it is listening, and APP_URL has to name
  // the port it ends up on, so the app is mounted into an outer one.
  const outer = express();
  appServer = await new Promise<Server>((resolve) => {
    const listening = outer.listen(0, '127.0.0.1', () => resolve(listening));
  });
  appUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
  vi.stubEnv('APP_URL', setAppUrl ? appUrl : '');
  auth = createTestAuth(db).auth;
  outer.use(createApp({ db, auth, limiter: createRateLimiter(), ...createTestStorageDeps(db), staticDir }));
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await rm(staticDir, { recursive: true, force: true });
  await provider.close();
  await closeTestDb(db);
});

/**
 * Pairs the provider over HTTP, as the Settings page does, so the redirect URI is built from the address used.
 *
 * @param [userId] - Who pairs: the owner, or nobody while there is none.
 */
async function pair(userId: string | null = null): Promise<void> {
  const token = userId === null ? undefined : await createSessionToken(auth, userId);
  const response = await fetch(`${appUrl}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ query: PAIR, variables: { url: provider.setupUrl() } }),
  });
  expect(await response.json()).toEqual({ data: { pairSso: { providers: [{ source: 'PAIRED' }] } } });
}

/** The cookies a response set, as a request's Cookie header. */
function cookiesFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
}

/** Walks the browser through a sign-in: the start route, the provider, the callback. */
async function signIn(tamper?: (callback: URL) => void): Promise<{ location: URL; callback: Response }> {
  const start = await fetch(`${appUrl}${ssoSignInPath(PROVIDER_ID)}`, { redirect: 'manual' });
  expect(start.status).toBe(HttpStatus.Found);
  const authorizeUrl = start.headers.get('location') ?? '';
  expect(authorizeUrl.startsWith(`${provider.issuer}/auth?`)).toBe(true);

  const { code, state, redirectUri } = provider.authorize(authorizeUrl);
  expect(redirectUri).toBe(`${appUrl}${SSO_CALLBACK_PATH}/${PROVIDER_ID}`);
  const back = new URL(redirectUri);
  back.searchParams.set('code', code);
  back.searchParams.set('state', state);
  back.searchParams.set('iss', provider.issuer);
  tamper?.(back);
  const callback = await fetch(back, { redirect: 'manual', headers: { cookie: cookiesFrom(start) } });
  expect(callback.status).toBe(HttpStatus.Found);
  return { location: new URL(callback.headers.get('location') ?? ''), callback };
}

function verify(token: string) {
  return createClient(db, null, { auth }).run(VERIFY, { token });
}

type Verified = { verifyOneTimeToken: { token: string; user: { id: string; name: string | null } } };

describe('OIDC sign-in', () => {
  it('lands on /auth/sso with a one-time token the app swaps for a session', async () => {
    await pair();
    const { location, callback } = await signIn();
    expect(location.origin + location.pathname).toBe(`${appUrl}/auth/sso`);
    // The session goes to the app as a bearer token, never as a cookie or a header on the redirect.
    expect(callback.headers.getSetCookie().some((cookie) => cookie.includes('session_token'))).toBe(false);
    expect(callback.headers.get('set-auth-token')).toBeNull();

    const token = location.searchParams.get('token') ?? '';
    const result = await verify(token);
    expect(result.errors).toBeUndefined();
    const session = (result.data as Verified).verifyOneTimeToken;
    expect(await sessionUserId(auth, session.token)).toBe(session.user.id);
    expect(session.user.name).toBe('Ada');

    // Spent, and a spent token is bad input, not a signed-out session.
    const again = await createClient(db, null, { auth }).expectError(VERIFY, { token });
    expect(again.code).toBe(ErrorCode.BadUserInput);
  });

  it('builds the redirect URI from the address the browser used when APP_URL is unset', async () => {
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await startApp({ setAppUrl: false });
    await pair();
    // signIn checks the redirect URI is under appUrl — here the listener's own 127.0.0.1 port, not the
    // localhost:3005 default — and the provider refuses the code unless the token exchange sends the same one.
    const { location } = await signIn();
    expect(location.origin + location.pathname).toBe(`${appUrl}/auth/sso`);
    const result = await verify(location.searchParams.get('token') ?? '');
    expect(result.errors).toBeUndefined();
  });

  // A browser drops a Secure cookie over http, so the state cookie would never
  // come back. better-auth would make it Secure in production on its own.
  it('sets the state cookie without Secure when APP_URL is unset, so it survives plain http', async () => {
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await startApp({ setAppUrl: false });
    await pair();
    const start = await fetch(`${appUrl}${ssoSignInPath(PROVIDER_ID)}`, { redirect: 'manual' });
    const cookies = start.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    expect(cookies.some((cookie) => /;\s*secure/i.test(cookie) || cookie.startsWith('__Secure-'))).toBe(false);
  });

  it('sets the state cookie Secure when APP_URL is https', async () => {
    vi.stubEnv('APP_URL', 'https://s3am.example.com');
    const ctx = await createTestAuth(db).auth.$context;
    expect(ctx.authCookies.sessionToken.attributes.secure).toBe(true);
  });

  it('signs an existing account in by the address the provider vouches for', async () => {
    const existing = await createUser(db, 'ada@example.com');
    await pair(existing);
    const { location } = await signIn();
    const result = await verify(location.searchParams.get('token') ?? '');
    expect((result.data as Verified).verifyOneTimeToken.user.id).toBe(existing);
  });

  it('names a new account from preferred_username when the provider sends no name', async () => {
    await pair();
    provider.profile = { sub: 'u2', email: 'bob@example.com', preferred_username: 'bobby' };
    const { location } = await signIn();
    const result = await verify(location.searchParams.get('token') ?? '');
    expect((result.data as Verified).verifyOneTimeToken.user.name).toBe('bobby');
  });

  it("names a new account from the address's local part when the provider sends no name or username", async () => {
    await pair();
    provider.profile = { sub: 'u2', email: 'bob@example.com' };
    const { location } = await signIn();
    const result = await verify(location.searchParams.get('token') ?? '');
    expect((result.data as Verified).verifyOneTimeToken.user.name).toBe('bob');
  });

  it('refuses a second account, sending the browser back to the login page with OWNER_EXISTS', async () => {
    const owner = await createUser(db, 'owner@example.com');
    await pair(owner);
    const { location } = await signIn();
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBe(OWNER_EXISTS_CODE);
    expect(location.searchParams.get('token')).toBeNull();
    const rows = await db.select({ id: dbSchema.users.id }).from(dbSchema.users);
    expect(rows).toEqual([{ id: owner }]);
  });

  it('sends a user with no address back to the login page', async () => {
    await pair();
    provider.profile = { sub: 'u3', name: 'No Mail' };
    const { location } = await signIn();
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBeTruthy();
    expect(location.searchParams.get('token')).toBeNull();
  });

  it('refuses a callback whose state does not match', async () => {
    await pair();
    const { location } = await signIn((back) => back.searchParams.set('state', 'forged'));
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBeTruthy();
    expect(location.searchParams.get('token')).toBeNull();
  });
});

describe('authConfig.ssoProviders', () => {
  it('is empty without a provider', async () => {
    const data = await createClient(db, null, { auth }).expectOk(CONFIG);
    expect(data.authConfig.ssoProviders).toEqual([]);
  });

  it('ignores OIDC_* in the environment: pairing is the only way to add a provider', async () => {
    vi.stubEnv('OIDC_ISSUER', provider.issuer);
    vi.stubEnv('OIDC_CLIENT_ID', 'someone');
    const data = await createClient(db, null, { auth }).expectOk(CONFIG);
    expect(data.authConfig.ssoProviders).toEqual([]);
  });

  it('names the paired provider and where to start', async () => {
    await pair();
    const data = await createClient(db, null, { auth }).expectOk(CONFIG);
    expect(data.authConfig.ssoProviders).toEqual([
      { providerId: PROVIDER_ID, name: 'heautou', signInPath: ssoSignInPath(PROVIDER_ID) },
    ]);
  });
});
