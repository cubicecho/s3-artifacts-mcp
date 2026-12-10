import * as dbSchema from '@cubicecho/s3-artifacts-mcp-db/schema';
import { createSetupGate, type SetupGate, SetupRefusal } from '@cubicecho/server-kit/auth';
import { createRateLimiter } from '@cubicecho/server-kit/rate-limit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestMagicLink } from '../../auth/better-auth.ts';
import { OWNER_EXISTS_MESSAGE } from '../../auth/owner.ts';
import { recoveryLink } from '../../auth/recovery.ts';
import { appUrl } from '../../core/config.ts';
import { ErrorCode } from '../../core/errors.ts';
import {
  closeTestDb,
  createClient,
  createTestAuth,
  createTestDb,
  openGate,
  sessionUserId,
  type TestAuth,
  type TestClient,
  type TestDb,
} from '../helpers.ts';

const REQUEST = `mutation($email: String!) { requestSignIn(email: $email) }`;

const SET_UP = `
  mutation($email: String!, $code: String) { setUp(email: $email, code: $code) { token user { id email name emailVerified } } }
`;

const CREATE_LINK = 'mutation { createSignInLink { token expiresAt } }';

const SPEND_LINK = 'mutation($token: String!) { spendSignInLink(token: $token) { token user { id } } }';

const CHANGE_EMAIL = 'mutation($email: String!) { changeEmail(email: $email) { email } }';

const VERIFY = `mutation($token: String!) { verifyMagicLink(token: $token) { token user { id email } } }`;

const SIGN_OUT = `mutation { signOut }`;

const ME = `{ me { id email } }`;

const AUTH_CONFIG = `{ authConfig { magicLink hasOwner setup { needsCode codeIsInLog endsAt } } }`;

const OWNER = 'owner@example.com';
const CODE = 'a-code-someone-chose';

let db: TestDb;
let testAuth: TestAuth;
let anonymous: TestClient;

beforeEach(async () => {
  db = await createTestDb();
  testAuth = createTestAuth(db);
  anonymous = createClient(db, null, { auth: testAuth.auth });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTestDb(db);
});

/** Sets the instance up, as its first visitor does. */
async function setUp(email = OWNER) {
  return (await anonymous.expectOk(SET_UP, { email })).setUp;
}

/** Every error extension an operation is refused with. */
async function refusalOf(client: TestClient, query: string, variables: Record<string, unknown>) {
  const { errors } = await client.run(query, variables);
  expect(errors).toHaveLength(1);
  return errors?.[0]?.extensions;
}

/** Requests a link and returns the token it was delivered with. */
async function magicToken(email: string): Promise<string> {
  await anonymous.expectOk(REQUEST, { email });
  const link = testAuth.links.at(-1);
  if (link === undefined) {
    throw new Error(`No magic link was delivered for ${email}.`);
  }
  return link.token;
}

describe('setUp', () => {
  it('makes the first visitor the owner and signs them in, their address unverified', async () => {
    const { token, user } = await setUp('Grace.Hopper@Example.com ');

    expect(user).toMatchObject({ email: 'grace.hopper@example.com', name: 'grace.hopper', emailVerified: false });
    expect(await sessionUserId(testAuth.auth, token)).toBe(user.id);
    expect((await anonymous.expectOk(AUTH_CONFIG)).authConfig).toMatchObject({ hasOwner: true, setup: null });
  });

  it('makes the settings row, as any new account gets', async () => {
    const { user } = await setUp();
    expect(await db.select().from(dbSchema.appSettings)).toMatchObject([{ userId: user.id }]);
  });

  it('is refused once there is an owner', async () => {
    const { user } = await setUp();
    expect(await refusalOf(anonymous, SET_UP, { email: 'stranger@example.com' })).toMatchObject({
      code: ErrorCode.Conflict,
      reason: SetupRefusal.AlreadyDone,
    });
    expect(await db.select({ id: dbSchema.users.id }).from(dbSchema.users)).toEqual([{ id: user.id }]);
  });

  it('gives one of many at once the instance', async () => {
    const emails = ['a', 'b', 'c', 'd'].map((name) => `${name}@example.com`);
    const results = await Promise.all(emails.map((email) => anonymous.run(SET_UP, { email })));
    expect(results.filter(({ errors }) => errors === undefined)).toHaveLength(1);
    expect(await db.select().from(dbSchema.users)).toHaveLength(1);
  });

  it('needs the code where there is one, and is throttled against guessing it', async () => {
    const setupGate = createSetupGate({ code: CODE, open: true, startedAt: new Date() });
    const { auth } = createTestAuth(db, { setupGate });
    const client = createClient(db, null, { auth, limiter: createRateLimiter({ maxAttempts: 3 }) });
    for (const code of [null, 'wrong']) {
      expect(await refusalOf(client, SET_UP, { email: OWNER, code })).toMatchObject({
        code: ErrorCode.Forbidden,
        reason: SetupRefusal.WrongCode,
      });
    }
    expect((await client.expectOk(SET_UP, { email: OWNER, code: CODE })).setUp.user.email).toBe(OWNER);
    expect((await client.expectError(SET_UP, { email: OWNER, code: CODE })).code).toBe(ErrorCode.TooManyRequests);
  });

  it('is refused once open setup has closed', async () => {
    const { auth } = createTestAuth(db, { setupGate: openGate(new Date(0)) });
    expect(await refusalOf(createClient(db, null, { auth }), SET_UP, { email: OWNER })).toMatchObject({
      code: ErrorCode.Forbidden,
      reason: SetupRefusal.WindowClosed,
    });
  });

  it('refuses something that is not an address', async () => {
    expect((await anonymous.expectError(SET_UP, { email: 'not-an-address' })).code).toBe(ErrorCode.BadUserInput);
  });
});

describe('requestSignIn', () => {
  it('emails the owner a link to the verify screen', async () => {
    await setUp();
    expect((await anonymous.expectOk(REQUEST, { email: ' OWNER@example.com ' })).requestSignIn).toBe(true);

    const link = testAuth.links.at(-1);
    expect(link?.email).toBe(OWNER);
    expect(link?.url).toBe(`${appUrl()}/auth/verify?token=${link?.token}`);
  });

  it('points the link at where the caller is', async () => {
    await setUp();
    const { auth } = testAuth;
    await createClient(db, null, { auth, origin: 'https://docs.example.com' }).expectOk(REQUEST, { email: OWNER });
    expect(testAuth.links.at(-1)?.url).toMatch(/^https:\/\/docs\.example\.com\/auth\/verify\?token=/);
  });

  it('emails nothing before the instance is set up', async () => {
    expect(await refusalOf(anonymous, REQUEST, { email: OWNER })).toMatchObject({
      code: ErrorCode.Forbidden,
      reason: SetupRefusal.Required,
    });
    expect(testAuth.links).toEqual([]);
  });

  it('says so on an instance that cannot email, which makes no link', async () => {
    await setUp();
    const { auth } = createTestAuth(db, { canEmail: false });
    const client = createClient(db, null, { auth });
    expect(await client.expectError(REQUEST, { email: OWNER })).toMatchObject({
      code: ErrorCode.BadUserInput,
      message: expect.stringMatching(/cannot email/),
    });
    expect((await client.expectError(VERIFY, { token: 'anything' })).code).toBe(ErrorCode.BadUserInput);
    expect(await db.select().from(dbSchema.verifications)).toEqual([]);
  });

  it('refuses something that is not an address as bad input', async () => {
    const error = await anonymous.expectError(REQUEST, { email: 'not-an-address' });

    expect(error.code).toBe(ErrorCode.BadUserInput);
  });
});

describe('verifyMagicLink', () => {
  it('signs the owner in again, and verifies their address', async () => {
    const owner = await setUp();

    const { verifyMagicLink } = await anonymous.expectOk(VERIFY, { token: await magicToken(OWNER) });

    expect(verifyMagicLink.user.id).toBe(owner.user.id);
    expect(await sessionUserId(testAuth.auth, verifyMagicLink.token)).toBe(owner.user.id);
    expect(await db.select().from(dbSchema.users)).toMatchObject([{ emailVerified: true }]);
  });

  it('refuses a link that has already been used', async () => {
    await setUp();
    const token = await magicToken(OWNER);
    await anonymous.expectOk(VERIFY, { token });

    const error = await anonymous.expectError(VERIFY, { token });

    expect(error.code).toBe(ErrorCode.BadUserInput);
  });

  it('rejects a garbage token as bad input, not as an expired session', async () => {
    const error = await anonymous.expectError(VERIFY, { token: 'not-a-token' });

    // UNAUTHENTICATED would make the client drop its token and bounce to /login,
    // so a mistyped link must never report as one.
    expect(error.code).toBe(ErrorCode.BadUserInput);
  });
});

describe('a link for another device', () => {
  /** The owner's client, signed in. */
  async function owner() {
    const { token, user } = await setUp();
    return { client: createClient(db, user.id, { auth: testAuth.auth, token }), token, userId: user.id };
  }

  it('signs the owner in with a session of its own, once', async () => {
    const { client, token, userId } = await owner();
    const { createSignInLink } = await client.expectOk(CREATE_LINK);
    const { spendSignInLink } = await anonymous.expectOk(SPEND_LINK, { token: createSignInLink.token });
    expect(spendSignInLink.user.id).toBe(userId);
    expect(spendSignInLink.token).not.toBe(token);
    expect(await sessionUserId(testAuth.auth, spendSignInLink.token)).toBe(userId);

    const again = await anonymous.expectError(SPEND_LINK, { token: createSignInLink.token });
    expect(again.code).toBe(ErrorCode.BadUserInput);
  });

  it('is made only by someone signed in', async () => {
    await setUp();
    expect((await anonymous.expectError(CREATE_LINK)).code).toBe(ErrorCode.Unauthenticated);
  });

  it('cannot be guessed past the budget', async () => {
    const client = createClient(db, null, { auth: testAuth.auth, limiter: createRateLimiter({ maxAttempts: 1 }) });
    expect((await client.expectError(SPEND_LINK, { token: 'guess' })).code).toBe(ErrorCode.BadUserInput);
    expect((await client.expectError(SPEND_LINK, { token: 'guess' })).code).toBe(ErrorCode.TooManyRequests);
  });

  it('is what the recovery command makes for the owner, and it makes no account', async () => {
    expect(await recoveryLink(db, testAuth.auth, 'https://docs.example.com')).toBeNull();
    expect(await db.select().from(dbSchema.users)).toEqual([]);

    const { userId } = await owner();
    const link = await recoveryLink(db, testAuth.auth, 'https://docs.example.com');
    const url = new URL(link?.url ?? '');
    expect(url).toMatchObject({ origin: 'https://docs.example.com', pathname: '/auth/link', search: '' });
    const token = new URLSearchParams(url.hash.slice(1)).get('token');
    expect((await anonymous.expectOk(SPEND_LINK, { token })).spendSignInLink.user.id).toBe(userId);
  });
});

describe('changeEmail', () => {
  it('fixes a mistyped address while nothing has verified it, and only then', async () => {
    const { token, user } = await setUp('ownr@example.com');
    const client = createClient(db, user.id, { auth: testAuth.auth, token });
    expect((await client.expectOk(CHANGE_EMAIL, { email: ' Owner@Example.com' })).changeEmail.email).toBe(OWNER);
    expect((await client.expectOk(CHANGE_EMAIL, { email: OWNER })).changeEmail.email).toBe(OWNER);

    await anonymous.expectOk(VERIFY, { token: await magicToken(OWNER) });
    const error = await client.expectError(CHANGE_EMAIL, { email: 'other@example.com' });
    expect(error.code).toBe(ErrorCode.BadUserInput);
    expect(await db.select().from(dbSchema.users)).toMatchObject([{ email: OWNER }]);
  });

  it('is the caller’s own, and refuses what is not an address', async () => {
    const { token, user } = await setUp();
    expect((await anonymous.expectError(CHANGE_EMAIL, { email: 'x@example.com' })).code).toBe(
      ErrorCode.Unauthenticated,
    );
    const client = createClient(db, user.id, { auth: testAuth.auth, token });
    expect((await client.expectError(CHANGE_EMAIL, { email: 'nope' })).code).toBe(ErrorCode.BadUserInput);
  });
});

describe('me', () => {
  it('is the signed-in user', async () => {
    const { user } = await setUp();

    const { me } = await createClient(db, user.id).expectOk(ME);

    expect(me).toEqual({ id: user.id, email: OWNER });
  });

  it('is UNAUTHENTICATED without a session', async () => {
    const error = await anonymous.expectError(ME);

    // The settings screen is the first thing an ended session hits, and this is
    // the code the client watches for to send someone back to /login.
    expect(error.code).toBe(ErrorCode.Unauthenticated);
  });
});

describe('signOut', () => {
  it('ends the session the request carries', async () => {
    const { token, user } = await setUp();
    const signedIn = createClient(db, user.id, { auth: testAuth.auth, token });

    const { signOut } = await signedIn.expectOk(SIGN_OUT);

    expect(signOut).toBe(true);
    expect(await sessionUserId(testAuth.auth, token)).toBeNull();
  });

  it('is false when there was no session', async () => {
    const { signOut } = await anonymous.expectOk(SIGN_OUT);

    expect(signOut).toBe(false);
  });
});

describe('authConfig', () => {
  it('says how an instance with no owner is set up, and never the code', async () => {
    const answer = async (setupGate: SetupGate) => {
      const { auth } = createTestAuth(db, { setupGate, canEmail: false });
      return (await createClient(db, null, { auth }).expectOk(AUTH_CONFIG)).authConfig;
    };
    const startedAt = new Date();
    const open = openGate(startedAt);
    expect(await answer(open)).toEqual({
      magicLink: false,
      hasOwner: false,
      setup: { needsCode: false, codeIsInLog: false, endsAt: open.endsAt },
    });
    const chosen = createSetupGate({ code: CODE, open: false, startedAt });
    expect((await answer(chosen)).setup).toEqual({ needsCode: true, codeIsInLog: false, endsAt: null });
    const made = createSetupGate({ open: false, startedAt });
    expect((await answer(made)).setup).toEqual({ needsCode: true, codeIsInLog: true, endsAt: null });
  });

  it('says whether it can email links', async () => {
    expect((await anonymous.expectOk(AUTH_CONFIG)).authConfig.magicLink).toBe(true);
  });
});

describe('the owner gate', () => {
  it('refuses a link for a second address, and sends none', async () => {
    await setUp();

    const error = await anonymous.expectError(REQUEST, { email: 'stranger@example.com' });

    expect(error).toEqual({ code: ErrorCode.Forbidden, message: OWNER_EXISTS_MESSAGE });
    expect(testAuth.links).toEqual([]);
  });

  it('refuses a link for a second address that was sent all the same', async () => {
    const owner = await setUp();
    // Past requestSignIn, straight to better-auth.
    await requestMagicLink(testAuth.auth, 'stranger@example.com');

    const error = await anonymous.expectError(VERIFY, { token: testAuth.links.at(-1)?.token });

    expect(error).toEqual({ code: ErrorCode.Forbidden, message: OWNER_EXISTS_MESSAGE });
    const rows = await db.select({ id: dbSchema.users.id }).from(dbSchema.users);
    expect(rows).toEqual([{ id: owner.user.id }]);
  });
});

describe('sign-in rate limit', () => {
  const from = (ip: string, limiter = createRateLimiter({ maxAttempts: 2 })) =>
    createClient(db, null, { auth: testAuth.auth, limiter, ip });

  it('refuses the request past the budget for one address', async () => {
    const client = from('198.51.100.1');
    await client.expectError(REQUEST, { email: 'a@example.com' });
    await client.expectError(REQUEST, { email: 'b@example.com' });

    const error = await client.expectError(REQUEST, { email: 'c@example.com' });

    expect(error.code).toBe(ErrorCode.TooManyRequests);
  });

  it('counts by account across addresses and spellings', async () => {
    const limiter = createRateLimiter({ maxAttempts: 2 });
    await from('198.51.100.1', limiter).expectError(REQUEST, { email: 'alice@example.com' });
    await from('198.51.100.2', limiter).expectError(REQUEST, { email: ' Alice@Example.com' });

    const error = await from('198.51.100.3', limiter).expectError(REQUEST, { email: 'ALICE@example.com' });

    expect(error.code).toBe(ErrorCode.TooManyRequests);
  });

  it('refuses token guesses past the budget', async () => {
    const client = from('198.51.100.1');
    await client.expectError(VERIFY, { token: 'guess-1' });
    await client.expectError(VERIFY, { token: 'guess-2' });

    const error = await client.expectError(VERIFY, { token: 'guess-3' });

    expect(error.code).toBe(ErrorCode.TooManyRequests);
  });
});
