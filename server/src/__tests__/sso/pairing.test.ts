import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PairingFailure } from '@cubicecho/better-auth-oidc-pairing';
import { ssoProviders, users } from '@cubicecho/s3-artifacts-mcp-db/schema';
import { createSetupGate, SETUP_DEFAULTS, SetupRefusal } from '@cubicecho/server-kit/auth';
import { createRateLimiter } from '@cubicecho/server-kit/rate-limit';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Auth } from '../../auth/better-auth.ts';
import { isOwner, OWNER_EXISTS_CODE } from '../../auth/owner.ts';
import { AUTH_DEFAULTS } from '../../core/defaults.ts';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus, MS_PER_MINUTE } from '../../core/wire.ts';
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
  openGate,
  type TestDb,
} from '../helpers.ts';
import { CLIENT_ID, type FakeProvider, REGISTRATION_TOKEN, startFakeProvider } from './fake-provider.ts';

// Pairing with a provider by pasting a setup URL, through the app's GraphQL and
// the pairing plugin, against a stand-in for heautou's Dynamic Client Registration.

const SETUP = `query {
  ssoSetup { canPair maxProviders providers { providerId name source issuer redirectUri } }
}`;
const PAIR = 'mutation ($url: String!) { pairSso(setupUrl: $url) { canPair providers { providerId name source } } }';
const PAIR_WITH_CODE =
  'mutation ($url: String!, $code: String) { pairSso(setupUrl: $url, setupCode: $code) { providers { providerId } } }';
const UNPAIR = 'mutation ($id: String!) { unpairSso(providerId: $id) { providers { providerId } } }';
const CONFIG = '{ authConfig { ssoProviders { providerId name signInPath } } }';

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
async function client(userId: string | null = null, as = auth) {
  const token = userId === null ? undefined : await createSessionToken(as, userId);
  return createClient(db, userId, { auth: as, token });
}

/** The one error an operation answers with, its message beside its extensions. */
async function errorOf(operation: string, variables: Record<string, unknown>, userId: string | null = null, as = auth) {
  const result = await (await client(userId, as)).run(operation, variables);
  expect(result.errors).toHaveLength(1);
  const [error] = result.errors ?? [];
  return { message: error?.message, ...error?.extensions };
}

function pairError(url: string, userId: string | null = null, as = auth) {
  return errorOf(PAIR, { url }, userId, as);
}

/** The providers `ssoSetup` lists, for whoever asks. */
async function providers(userId: string | null = null) {
  return (await (await client(userId)).expectOk(SETUP)).ssoSetup.providers;
}

/** An auth instance whose open setup has closed. */
function lateAuth(): Auth {
  const startedAt = new Date(Date.now() - (SETUP_DEFAULTS.openMinutes + 1) * MS_PER_MINUTE);
  return createTestAuth(db, { setupGate: openGate(startedAt) }).auth;
}

const CODE = 'a-code-someone-chose';

/** An auth instance that is set up with a code. */
function codedAuth(): Auth {
  return createTestAuth(db, { setupGate: createSetupGate({ code: CODE, open: false, startedAt: new Date() }) }).auth;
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
    expect((await (await client()).expectOk(CONFIG)).authConfig.ssoProviders).toEqual([]);
    expect((await (await client()).expectOk(SETUP)).ssoSetup).toMatchObject({
      providers: [],
      canPair: true,
      maxProviders: AUTH_DEFAULTS.oidcMaxProviders,
    });

    const data = await (await client()).expectOk(PAIR, { url: provider.setupUrl() });
    expect(data.pairSso).toEqual({
      canPair: true,
      providers: [{ providerId: 'heautou', name: 'heautou', source: SsoSource.Paired }],
    });

    expect(provider.registrations).toHaveLength(1);
    const [registration] = provider.registrations;
    expect(registration?.body).toEqual({
      client_name: 's3-artifacts-mcp',
      redirect_uris: [`${appUrl}${SSO_CALLBACK_PATH}/heautou`],
      token_endpoint_auth_method: 'client_secret_basic',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    });
    expect(await providers()).toEqual([
      {
        providerId: 'heautou',
        name: 'heautou',
        source: SsoSource.Paired,
        issuer: provider.issuer,
        redirectUri: `${appUrl}${SSO_CALLBACK_PATH}/heautou`,
      },
    ]);
    expect((await (await client()).expectOk(CONFIG)).authConfig.ssoProviders).toEqual([
      { providerId: 'heautou', name: 'heautou', signInPath: ssoSignInPath('heautou') },
    ]);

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
    expect(await providers()).toEqual([]);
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
    expect(await pairError('  ')).toMatchObject({ code: ErrorCode.BadUserInput, reason: PairingFailure.BadUrl });
  });

  it('will not pair the same issuer twice', async () => {
    await (await client()).expectOk(PAIR, { url: provider.setupUrl() });
    expect(await pairError(provider.setupUrl(undefined, 'again'))).toMatchObject({
      code: ErrorCode.Conflict,
      reason: 'ALREADY_PAIRED',
    });
    expect(provider.registrations).toHaveLength(1);
  });

  it('pairs a second provider beside the first, and the login page offers both', async () => {
    const second = await startFakeProvider();
    try {
      await (await client()).expectOk(PAIR, { url: provider.setupUrl() });
      const data = await (await client()).expectOk(PAIR, { url: second.setupUrl(undefined, 'keycloak') });
      expect(data.pairSso.providers.map((each: { providerId: string }) => each.providerId).sort()).toEqual([
        'heautou',
        'keycloak',
      ]);
      const { ssoProviders: offered } = (await (await client()).expectOk(CONFIG)).authConfig;
      expect(offered).toHaveLength(2);
      expect(offered).toContainEqual({
        providerId: 'keycloak',
        name: 'keycloak',
        signInPath: ssoSignInPath('keycloak'),
      });
    } finally {
      await second.close();
    }
  });

  it(`refuses a provider past the limit of ${AUTH_DEFAULTS.oidcMaxProviders}`, async () => {
    const others = await Promise.all(
      Array.from({ length: AUTH_DEFAULTS.oidcMaxProviders - 1 }, () => startFakeProvider()),
    );
    try {
      for (const [index, each] of [provider, ...others].entries()) {
        await (await client()).expectOk(PAIR, { url: each.setupUrl(undefined, `provider-${index}`) });
      }
      // Refused before anything is asked of the provider, so nothing has to answer at this one.
      expect(await pairError('http://127.0.0.1:1/oidc#setup=abc')).toMatchObject({
        code: ErrorCode.Conflict,
        reason: 'TOO_MANY_PROVIDERS',
      });
      expect(await providers()).toHaveLength(AUTH_DEFAULTS.oidcMaxProviders);
    } finally {
      await Promise.all(others.map((each) => each.close()));
    }
  });
});

describe('who may pair', () => {
  it('is anyone while there is no owner and setup is open', async () => {
    expect((await (await client()).expectOk(SETUP)).ssoSetup.canPair).toBe(true);
  });

  it('is nobody signed out once open setup has closed', async () => {
    const late = lateAuth();
    expect((await (await client(null, late)).expectOk(SETUP)).ssoSetup.canPair).toBe(false);
    const error = await pairError(provider.setupUrl(), null, late);
    expect(error).toMatchObject({ code: ErrorCode.Forbidden, reason: SetupRefusal.WindowClosed });
    expect(provider.registrations).toHaveLength(0);
  });

  it('is whoever has the setup code while there is no owner, where one is needed', async () => {
    const coded = codedAuth();
    const url = provider.setupUrl();
    for (const code of [null, 'wrong']) {
      expect(await errorOf(PAIR_WITH_CODE, { url, code }, null, coded)).toMatchObject({
        code: ErrorCode.Forbidden,
        reason: SetupRefusal.WrongCode,
      });
    }
    expect(provider.registrations).toHaveLength(0);
    const { pairSso } = await (await client(null, coded)).expectOk(PAIR_WITH_CODE, { url, code: CODE });
    expect(pairSso.providers).toEqual([{ providerId: 'heautou' }]);
  });

  it('is nobody with the code once there is an owner', async () => {
    await makeOwner('owner@example.com');
    const error = await errorOf(PAIR_WITH_CODE, { url: provider.setupUrl(), code: CODE }, null, codedAuth());
    expect(error).toMatchObject({ code: ErrorCode.Forbidden, reason: 'NOT_ALLOWED_TO_PAIR' });
    expect(provider.registrations).toHaveLength(0);
  });

  it('cannot guess the code past the setup budget', async () => {
    const limiter = createRateLimiter({ maxAttempts: 2 });
    const guesser = createClient(db, null, { auth: codedAuth(), limiter });
    const guess = () => guesser.expectError(PAIR_WITH_CODE, { url: provider.setupUrl(), code: 'guess' });
    expect((await guess()).code).toBe(ErrorCode.Forbidden);
    expect((await guess()).code).toBe(ErrorCode.Forbidden);
    expect((await guess()).code).toBe(ErrorCode.TooManyRequests);
  });

  it('is only the owner once there is one, at any time', async () => {
    const owner = await makeOwner('owner@example.com');
    const member = await createUser(db, 'member@example.com');

    const signedOut = (await (await client()).expectOk(SETUP)).ssoSetup;
    expect(signedOut.canPair).toBe(false);
    expect((await (await client(member)).expectOk(SETUP)).ssoSetup.canPair).toBe(false);
    expect((await (await client(owner)).expectOk(SETUP)).ssoSetup.canPair).toBe(true);

    const refusal = await pairError(provider.setupUrl());
    expect(refusal).toMatchObject({ code: ErrorCode.Forbidden, reason: 'NOT_ALLOWED_TO_PAIR' });
    expect(refusal.message).toMatch(/Only the owner/);
    expect(await pairError(provider.setupUrl(), member)).toMatchObject({ code: ErrorCode.Forbidden });
    expect(provider.registrations).toHaveLength(0);

    // Setup is only for an instance with no owner: the owner pairs long after it closed.
    await (await client(owner, lateAuth())).expectOk(PAIR, { url: provider.setupUrl() });
    expect(await providers(owner)).toMatchObject([{ source: SsoSource.Paired, issuer: provider.issuer }]);
    expect(await providers()).toMatchObject([{ issuer: null }]);
  });

  const TEST_SOURCE = { method: 'test' };

  it('makes the first account better-auth creates the owner, and refuses a second', async () => {
    const internal = (await auth.$context).internalAdapter;
    const first = await auth.setupGate.as(null, () =>
      internal.createUser({ email: 'first@example.com', name: 'first', emailVerified: true }, TEST_SOURCE),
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

    const data = await (await client(owner)).expectOk(UNPAIR, { id: 'heautou' });
    expect(data.unpairSso).toEqual({ providers: [] });
    expect(provider.deletions).toEqual([`Bearer ${REGISTRATION_TOKEN}`]);
    expect((await (await client(owner)).expectOk(CONFIG)).authConfig.ssoProviders).toEqual([]);

    // With nothing paired, the sign-in route sends the browser back to the login page.
    const start = await fetch(`${appUrl}${ssoSignInPath('heautou')}`, { redirect: 'manual' });
    const location = new URL(start.headers.get('location') ?? '');
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBeTruthy();
  });

  it('removes only the provider it names', async () => {
    const second = await startFakeProvider();
    try {
      const owner = await makeOwner('owner@example.com');
      await (await client(owner)).expectOk(PAIR, { url: provider.setupUrl() });
      await (await client(owner)).expectOk(PAIR, { url: second.setupUrl(undefined, 'keycloak') });
      const data = await (await client(owner)).expectOk(UNPAIR, { id: 'keycloak' });
      expect(data.unpairSso).toEqual({ providers: [{ providerId: 'heautou' }] });
      expect(provider.deletions).toEqual([]);
      expect(second.deletions).toHaveLength(1);
    } finally {
      await second.close();
    }
  });

  it('answers NOT_FOUND for an id no provider has', async () => {
    const owner = await makeOwner('owner@example.com');
    expect(await errorOf(UNPAIR, { id: 'nothing' }, owner)).toMatchObject({
      code: ErrorCode.NotFound,
      reason: 'NO_SUCH_PROVIDER',
    });
  });

  it('counts a client the provider already removed as gone', async () => {
    const owner = await makeOwner('owner@example.com');
    await (await client(owner)).expectOk(PAIR, { url: provider.setupUrl() });
    provider.deleteStatus = 401;
    await (await client(owner)).expectOk(UNPAIR, { id: 'heautou' });
    expect(await providers(owner)).toEqual([]);
  });

  it('forgets the pairing even when the provider will not delete the client', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const owner = await makeOwner('owner@example.com');
    await (await client(owner)).expectOk(PAIR, { url: provider.setupUrl() });
    provider.deleteStatus = 500;
    await (await client(owner)).expectOk(UNPAIR, { id: 'heautou' });
    expect(await providers(owner)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[sso]'));
  });

  it('is the owner’s once there is one', async () => {
    await (await client()).expectOk(PAIR, { url: provider.setupUrl() });
    await makeOwner('owner@example.com');
    // Past the owner gate, straight into the table: an account that is not the owner's.
    const member = await createUser(db, 'member@example.com');
    expect(await errorOf(UNPAIR, { id: 'heautou' }, member)).toMatchObject({ code: ErrorCode.Forbidden });
    expect(await providers()).toHaveLength(1);
  });
});

describe('a provider set in the environment', () => {
  // This app pins none, but a row the plugin wrote that way (from another build, or by hand) must not break it.
  beforeEach(async () => {
    await db.insert(ssoProviders).values({
      providerId: 'oidc',
      issuer: 'https://env.example.com/oidc',
      domain: 'env.example.com',
      name: 'Company SSO',
      source: 'env',
      oidcConfig: JSON.stringify({ clientId: 'app', clientSecret: 'secret' }),
    });
  });

  it('is listed, and offered on the login page', async () => {
    expect(await providers()).toEqual([
      expect.objectContaining({ providerId: 'oidc', name: 'Company SSO', source: SsoSource.Env }),
    ]);
    expect((await (await client()).expectOk(CONFIG)).authConfig.ssoProviders).toEqual([
      { providerId: 'oidc', name: 'Company SSO', signInPath: ssoSignInPath('oidc') },
    ]);
  });

  it('cannot be unpaired from the app', async () => {
    const owner = await makeOwner('owner@example.com');
    expect(await errorOf(UNPAIR, { id: 'oidc' }, owner)).toMatchObject({
      code: ErrorCode.Forbidden,
      reason: 'SET_BY_ENVIRONMENT',
    });
    expect(await providers(owner)).toHaveLength(1);
  });

  it('leaves room for the paired providers beside it', async () => {
    await (await client()).expectOk(PAIR, { url: provider.setupUrl() });
    expect(await providers()).toHaveLength(2);
  });
});
