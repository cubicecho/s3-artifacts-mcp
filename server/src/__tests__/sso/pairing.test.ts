import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PairingFailure } from '@cubicecho/better-auth-oidc-pairing';
import { users } from '@cubicecho/s3-artifacts-mcp-db/schema';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Auth } from '../../auth/better-auth.ts';
import { isOwner, OWNER_EXISTS_CODE } from '../../auth/owner.ts';
import { createRateLimiter } from '../../auth/rate-limit.ts';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus } from '../../core/wire.ts';
import { createApp } from '../../http/app.ts';
import { SSO_CALLBACK_PATH, ssoSignInPath } from '../../http/sso.ts';
import { SsoSource } from '../../sso/resolvers.ts';
import {
  closeTestDb,
  createClient,
  createSessionToken,
  createTestAuth,
  createTestDb,
  createTestStorageDeps,
  createUser,
  type TestDb,
} from '../helpers.ts';
import { CLIENT_ID, type FakeProvider, REGISTRATION_TOKEN, startFakeProvider } from './fake-provider.ts';

// Pairing with a provider by pasting a setup URL, through the app's GraphQL and
// the pairing plugin, against a stand-in for heautou's Dynamic Client Registration.

const SETUP = 'query { ssoSetup { source issuer name canPair redirectUri } }';
const PAIR = 'mutation ($url: String!) { pairSso(setupUrl: $url) { source name canPair } }';
const UNPAIR = 'mutation { unpairSso { source name } }';
const CONFIG = '{ authConfig { sso { name signInPath } } }';

let db: TestDb;
let provider: FakeProvider;
let auth: Auth;
let appServer: Server;
let appUrl: string;

beforeEach(async () => {
  db = await createTestDb();
  provider = await startFakeProvider();
  // createApp builds the routes before it listens, and APP_URL has to name the port it ends up on.
  const outer = express();
  appServer = await new Promise<Server>((resolve) => {
    const listening = outer.listen(0, '127.0.0.1', () => resolve(listening));
  });
  appUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
  // The redirect URI registered with the provider is built from it.
  vi.stubEnv('APP_URL', appUrl);
  auth = createTestAuth(db).auth;
  outer.use(createApp({ db, auth, limiter: createRateLimiter(), ...createTestStorageDeps(db) }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => appServer.close(() => resolve()));
  await provider.close();
  await closeTestDb(db);
});

/** A client signed in as a user, with a real session, which is what the pairing plugin reads the caller from. */
async function client(userId: string | null = null) {
  const token = userId === null ? undefined : await createSessionToken(auth, userId);
  return createClient(db, userId, { auth, token });
}

async function pairError(url: string, userId: string | null = null) {
  const result = await (await client(userId)).run(PAIR, { url });
  expect(result.errors).toHaveLength(1);
  const [error] = result.errors ?? [];
  return { message: error?.message, ...error?.extensions };
}

/** How far before "now" the owner signed up, so no account made later in a test can tie with it. */
const OWNER_HEAD_START_MS = 60_000;

/** The instance's first account, which owns it, dated a minute back so no later one ties with it. */
async function makeOwner(email: string): Promise<string> {
  const [owner] = await db
    .insert(users)
    .values({ email, createdAt: new Date(Date.now() - OWNER_HEAD_START_MS) })
    .returning({ id: users.id });
  return owner.id;
}

describe('pairSso', () => {
  it('registers the instance and puts the button on the login page without a restart', async () => {
    expect((await (await client()).expectOk(CONFIG)).authConfig.sso).toBeNull();
    expect((await (await client()).expectOk(SETUP)).ssoSetup).toMatchObject({ source: SsoSource.None, canPair: true });

    const data = await (await client()).expectOk(PAIR, { url: provider.setupUrl() });
    expect(data.pairSso).toEqual({ source: SsoSource.Paired, name: 'heautou', canPair: true });

    expect(provider.registrations).toHaveLength(1);
    const [registration] = provider.registrations;
    expect(registration?.body).toEqual({
      client_name: 's3-artifacts-mcp',
      redirect_uris: [`${appUrl}${SSO_CALLBACK_PATH}/heautou`],
      token_endpoint_auth_method: 'client_secret_basic',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    });
    expect((await (await client()).expectOk(SETUP)).ssoSetup).toMatchObject({
      issuer: provider.issuer,
      redirectUri: `${appUrl}${SSO_CALLBACK_PATH}/heautou`,
    });
    expect((await (await client()).expectOk(CONFIG)).authConfig.sso).toEqual({
      name: 'heautou',
      signInPath: ssoSignInPath('heautou'),
    });

    // The running server's sign-in now goes to the provider, as the new client.
    const start = await fetch(`${appUrl}${ssoSignInPath('heautou')}`, { redirect: 'manual' });
    expect(start.status).toBe(HttpStatus.Found);
    const authorize = new URL(start.headers.get('location') ?? '');
    expect(`${authorize.origin}${authorize.pathname}`).toBe(`${provider.issuer}/auth`);
    expect(authorize.searchParams.get('client_id')).toBe(CLIENT_ID);
  });

  it('says a used or expired setup URL is spent, and keeps nothing', async () => {
    const error = await pairError(provider.setupUrl('iat-used'));
    expect(error).toMatchObject({ code: ErrorCode.BadUserInput, reason: PairingFailure.Expired });
    expect(error.message).toMatch(/new one/);
    expect((await (await client()).expectOk(SETUP)).ssoSetup.source).toBe(SsoSource.None);
  });

  it('passes on why the provider refused the registration', async () => {
    provider.answer = 'badRedirect';
    const error = await pairError(provider.setupUrl());
    expect(error).toMatchObject({ code: ErrorCode.BadUserInput, reason: PairingFailure.Refused });
    expect(error.message).toMatch(/redirect_uris must use https/);
  });

  it('says when the provider is rate limiting', async () => {
    provider.answer = 'rateLimited';
    expect(await pairError(provider.setupUrl())).toMatchObject({
      code: ErrorCode.TooManyRequests,
      reason: PairingFailure.RateLimited,
    });
  });

  it('refuses a discovery document that names another issuer, before sending the token', async () => {
    provider.claimedIssuer = 'https://evil.example.com/oidc';
    expect(await pairError(provider.setupUrl())).toMatchObject({
      code: ErrorCode.BadUserInput,
      reason: PairingFailure.NotAProvider,
    });
    expect(provider.registrations).toHaveLength(0);
  });

  it('says when nothing answers at the URL', async () => {
    expect(await pairError('http://127.0.0.1:1/oidc#setup=abc')).toMatchObject({
      reason: PairingFailure.NotAProvider,
    });
  });

  it('says when the provider cannot pair, and refuses an empty URL', async () => {
    provider.canRegister = false;
    expect(await pairError(provider.setupUrl())).toMatchObject({ reason: PairingFailure.NoRegistration });
    expect(await pairError('  ')).toMatchObject({ code: ErrorCode.BadUserInput });
  });

  it('will not pair over an existing pairing', async () => {
    await (await client()).expectOk(PAIR, { url: provider.setupUrl() });
    expect(await pairError(provider.setupUrl())).toMatchObject({ code: ErrorCode.Conflict });
  });
});

describe('who may pair', () => {
  it('is anyone while there is no owner', async () => {
    expect((await (await client()).expectOk(SETUP)).ssoSetup.canPair).toBe(true);
  });

  it('is only the owner once there is one', async () => {
    const owner = await makeOwner('owner@example.com');
    const member = await createUser(db, 'member@example.com');

    expect((await (await client()).expectOk(SETUP)).ssoSetup).toMatchObject({ canPair: false, issuer: null });
    expect((await (await client(member)).expectOk(SETUP)).ssoSetup.canPair).toBe(false);
    expect((await (await client(owner)).expectOk(SETUP)).ssoSetup.canPair).toBe(true);

    expect(await pairError(provider.setupUrl())).toMatchObject({ code: ErrorCode.Forbidden });
    expect(await pairError(provider.setupUrl(), member)).toMatchObject({ code: ErrorCode.Forbidden });
    expect(provider.registrations).toHaveLength(0);

    await (await client(owner)).expectOk(PAIR, { url: provider.setupUrl() });
    expect((await (await client(owner)).expectOk(SETUP)).ssoSetup).toMatchObject({
      source: SsoSource.Paired,
      issuer: provider.issuer,
    });
  });

  const TEST_SOURCE = { method: 'test' };

  it('makes the first account better-auth creates the owner, and refuses a second', async () => {
    const internal = (await auth.$context).internalAdapter;
    const first = await internal.createUser(
      { email: 'first@example.com', name: 'first', emailVerified: true },
      TEST_SOURCE,
    );
    await expect(
      internal.createUser({ email: 'second@example.com', name: 'second', emailVerified: true }, TEST_SOURCE),
    ).rejects.toMatchObject({ body: { code: OWNER_EXISTS_CODE } });
    expect(await isOwner(db, first.id)).toBe(true);
  });
});

describe('unpairSso', () => {
  it('deletes the client at the provider and takes the button away', async () => {
    const owner = await makeOwner('owner@example.com');
    await (await client(owner)).expectOk(PAIR, { url: provider.setupUrl() });

    const data = await (await client(owner)).expectOk(UNPAIR);
    expect(data.unpairSso).toEqual({ source: SsoSource.None, name: null });
    expect(provider.deletions).toEqual([`Bearer ${REGISTRATION_TOKEN}`]);
    expect((await (await client(owner)).expectOk(CONFIG)).authConfig.sso).toBeNull();

    // With nothing paired, the sign-in route sends the browser back to the login page.
    const start = await fetch(`${appUrl}${ssoSignInPath('heautou')}`, { redirect: 'manual' });
    const location = new URL(start.headers.get('location') ?? '');
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBeTruthy();
  });

  it('counts a client the provider already removed as gone', async () => {
    const owner = await makeOwner('owner@example.com');
    await (await client(owner)).expectOk(PAIR, { url: provider.setupUrl() });
    provider.deleteStatus = 401;
    await (await client(owner)).expectOk(UNPAIR);
    expect((await (await client(owner)).expectOk(SETUP)).ssoSetup.source).toBe(SsoSource.None);
  });

  it('forgets the pairing even when the provider will not delete the client', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const owner = await makeOwner('owner@example.com');
    await (await client(owner)).expectOk(PAIR, { url: provider.setupUrl() });
    provider.deleteStatus = 500;
    await (await client(owner)).expectOk(UNPAIR);
    expect((await (await client(owner)).expectOk(SETUP)).ssoSetup.source).toBe(SsoSource.None);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[sso]'));
  });

  it('is the owner’s once there is one', async () => {
    await (await client()).expectOk(PAIR, { url: provider.setupUrl() });
    await makeOwner('owner@example.com');
    // Past the owner gate, straight into the table: an account that is not the owner's.
    const member = await createUser(db, 'member@example.com');
    const result = await (await client(member)).run(UNPAIR);
    expect(result.errors?.[0]?.extensions?.code).toBe(ErrorCode.Forbidden);
    expect((await (await client()).expectOk(SETUP)).ssoSetup.source).toBe(SsoSource.Paired);
  });
});
