import * as dbSchema from '@cubicecho/s3-artifacts-mcp-db/schema';
import {
  asSetupRefusal,
  claimInstance,
  createSignInLink,
  SetupRefusal,
  sendsMagicLinks,
  setupRefused,
  spendSignInLink,
} from '@cubicecho/server-kit/auth';
import { eq } from 'drizzle-orm';
import { assertObjectType, extendSchema, type GraphQLSchema, parse } from 'graphql';
import { z } from 'zod';
import type { Context } from '../core/context.ts';
import { badInput, forbidden, requireAuth, unauthenticated } from '../core/errors.ts';
import { ssoSignInPath } from '../http/sso.ts';
import { listProviders } from '../sso/resolvers.ts';
import { requestMagicLink } from './better-auth.ts';
import { hasOwner, OWNER_EXISTS_CODE, OWNER_EXISTS_MESSAGE } from './owner.ts';
import { AuthFlow, throttle } from './throttle.ts';

const AUTH_SDL = parse(`
  "How this instance signs people in, so the client can render the right form."
  type AuthConfig {
    "Whether this instance can email sign-in links."
    magicLink: Boolean!
    "The OIDC providers to sign in with, one login button each. Empty when there are none."
    ssoProviders: [SsoProvider!]!
    """
    Whether someone owns this instance yet. False on a new instance, which \`setUp\` gives its owner; after that
    every other address is refused (FORBIDDEN).
    """
    hasOwner: Boolean!
    "While the instance has no owner: how it is set up. Null once it has one."
    setup: InstanceSetup
  }

  "How an instance with no owner is set up."
  type InstanceSetup {
    "Whether setting it up needs a code: the operator's SETUP_CODE, or the one in the server's log."
    needsCode: Boolean!
    "Whether the code is the one the server made up, so it is in its log."
    codeIsInLog: Boolean!
    "When setup without a code closes, until the server's next start. Null when a code is needed."
    endsAt: DateTime
  }

  "An OpenID Connect provider the login page offers."
  type SsoProvider {
    "The provider's id: the last part of signInPath."
    providerId: String!
    "What the button calls it: the name in the setup URL."
    name: String!
    "Where the button sends the browser, on this origin."
    signInPath: String!
  }

  type AuthSession {
    "Sent back as \`Authorization: Bearer <token>\`."
    token: String!
    user: User!
  }

  "A link that signs its user in on another device, once."
  type SignInLink {
    "Shown once. The link is the app's /auth/link with this as its fragment: #token=<token>."
    token: String!
    expiresAt: DateTime!
  }

  extend type Query {
    "The signed-in user. UNAUTHENTICATED when the session is missing or over."
    me: User!
    authConfig: AuthConfig!
  }

  extend type Mutation {
    """
    Makes an instance's owner and signs them in. The address is not verified, and can be changed until it is.
    FORBIDDEN with \`extensions.reason\` WRONG_SETUP_CODE, or SETUP_WINDOW_CLOSED when setup without a code has
    closed; CONFLICT with ALREADY_SET_UP or SETUP_IN_PROGRESS.
    """
    setUp(email: String!, code: String): AuthSession!
    """
    Emails a sign-in link. BAD_USER_INPUT where the instance cannot email, FORBIDDEN when the instance has an owner
    and this is not their address, or with reason SETUP_REQUIRED when it has none.
    """
    requestSignIn(email: String!): Boolean!
    "Makes a link that signs the caller in on another device. From a session only."
    createSignInLink: SignInLink!
    "Signs in with a link from createSignInLink or the recovery command, and uses it up."
    spendSignInLink(token: String!): AuthSession!
    "Changes the caller's address while nothing has verified it. BAD_USER_INPUT once something has."
    changeEmail(email: String!): User!
    verifyMagicLink(token: String!): AuthSession!
    "The last leg of an OIDC sign-in: the one-time token the callback put on /auth/sso, for a session."
    verifyOneTimeToken(token: String!): AuthSession!
    "Ends the caller's session. False when there was none."
    signOut: Boolean!
  }
`);

/** What an instance with no way to email a link says when asked for one. */
const CANNOT_EMAIL =
  'This instance cannot email sign-in links. Use a provider, a link from a device that is signed in, or ask whoever runs it.';

function normalizeEmail(email: string): string {
  const parsed = z.email().safeParse(email.trim().toLowerCase());
  if (parsed.success === false) {
    throw badInput('Enter a valid email address');
  }
  return parsed.data;
}

async function loadUser(ctx: Context, userId: string): Promise<dbSchema.User> {
  const [user] = await ctx.db.select().from(dbSchema.users).where(eq(dbSchema.users.id, userId));
  // A live session for a row that is gone — a restored database, a deleted
  // account. Same answer as an expired one: this session is over.
  if (!user) {
    throw unauthenticated();
  }
  return user;
}

/**
 * Whether better-auth refused because the instance has an owner: thrown by the owner gate from
 * `createUser`, or carried on the redirect a link verification ends with.
 *
 * @param error - What a better-auth call threw.
 * @returns True for the owner gate's refusal.
 */
function isOwnerRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const { body, headers } = error as { body?: { code?: unknown }; headers?: { get?: (name: string) => string | null } };
  if (body?.code === OWNER_EXISTS_CODE) {
    return true;
  }
  const location = headers?.get?.('location') ?? null;
  return (
    location !== null && URL.canParse(location) && new URL(location).searchParams.get('error') === OWNER_EXISTS_CODE
  );
}

/**
 * Refuses an address that cannot sign in because the instance belongs to someone else.
 *
 * @param ctx - The request.
 * @param email - The normalized address.
 * @throws FORBIDDEN when there is an owner and no account has this address.
 *
 * @remarks
 * Checked before a link is sent, so nobody waits for a link that cannot be spent. The owner gate in
 * better-auth (auth/owner.ts) is what actually refuses the account; this only says so sooner.
 */
async function refuseNewAddressOnOwnedInstance(ctx: Context, email: string): Promise<void> {
  const internal = (await ctx.auth.$context).internalAdapter;
  const existing = await internal.findUserByEmail(email);
  const isNewAddress = existing === null;
  if (isNewAddress && (await hasOwner(ctx.db))) {
    throw forbidden(OWNER_EXISTS_MESSAGE);
  }
}

/**
 * Adds the sign-in fields to the schema: `me`, `authConfig`, `setUp`, `requestSignIn`,
 * `verifyMagicLink`, `createSignInLink`, `spendSignInLink`, `changeEmail`, `verifyOneTimeToken` and `signOut`.
 *
 * @param schema - The generated schema, which must already have a Mutation type.
 * @returns The extended schema.
 *
 * @remarks
 * These fields are the only way to reach better-auth apart from the two OIDC redirects in
 * http/sso.ts. The sign-in mutations are throttled first, because better-auth's own limiter never runs
 * for `auth.api` calls.
 */
export function applyAuthExtension(schema: GraphQLSchema): GraphQLSchema {
  const extendedSchema = extendSchema(schema, AUTH_SDL);
  const fields = assertObjectType(extendedSchema.getType('Mutation')).getFields();
  const queries = assertObjectType(extendedSchema.getType('Query')).getFields();

  queries.me.resolve = (_parent: unknown, _args: unknown, context: Context) => loadUser(context, requireAuth(context));

  queries.authConfig.resolve = async (_parent: unknown, _args: unknown, context: Context) => {
    const { providers } = await listProviders(context);
    const { setupGate } = context.auth;
    const isOwned = await hasOwner(context.db);
    return {
      magicLink: sendsMagicLinks(context.auth),
      ssoProviders: providers.map(({ providerId, name }) => ({
        providerId,
        name,
        signInPath: ssoSignInPath(providerId),
      })),
      hasOwner: isOwned,
      setup: isOwned
        ? null
        : {
            needsCode: setupGate.needsCode,
            codeIsInLog: setupGate.generatedCode !== null,
            endsAt: setupGate.endsAt,
          },
    };
  };

  fields.setUp.resolve = async (_parent: unknown, args: { email: string; code?: string | null }, context: Context) => {
    throttle(context, AuthFlow.SetUp);
    const email = normalizeEmail(args.email);
    const [name = email] = email.split('@');
    const claim = { code: args.code ?? null, email, name };
    const { token, userId } = await claimInstance(context.auth, context.auth.setupGate, claim).catch(
      (error: unknown) => {
        // The owner gate refused it: someone else became the owner meanwhile.
        throw isOwnerRefusal(error) ? setupRefused(SetupRefusal.AlreadyDone) : error;
      },
    );
    console.log(`[setup] ${email} owns this instance now.`);
    return { token, user: await loadUser(context, userId) };
  };

  fields.requestSignIn.resolve = async (_parent: unknown, args: { email: string }, context: Context) => {
    throttle(context, AuthFlow.RequestSignIn, args.email);
    const email = normalizeEmail(args.email);
    if (sendsMagicLinks(context.auth) === false) {
      throw badInput(CANNOT_EMAIL);
    }
    await refuseNewAddressOnOwnedInstance(context, email);
    await requestMagicLink(context.auth, email, context.origin).catch((error: unknown) => {
      throw asSetupRefusal(error);
    });
    return true;
  };

  fields.createSignInLink.resolve = (_parent: unknown, _args: unknown, context: Context) =>
    createSignInLink(context.auth, requireAuth(context));

  fields.spendSignInLink.resolve = async (_parent: unknown, args: { token: string }, context: Context) => {
    throttle(context, AuthFlow.SpendSignInLink);
    const signedIn = await spendSignInLink(context.auth, args.token);
    if (signedIn === null) {
      throw badInput('Invalid or expired sign-in link');
    }
    return { token: signedIn.token, user: await loadUser(context, signedIn.userId) };
  };

  fields.changeEmail.resolve = async (_parent: unknown, args: { email: string }, context: Context) => {
    const userId = requireAuth(context);
    const { email: current, emailVerified } = await loadUser(context, userId);
    const newEmail = normalizeEmail(args.email);
    if (emailVerified) {
      throw badInput('This address has been verified, so it cannot be changed here.');
    }
    if (newEmail !== current) {
      await context.auth.api.changeEmail({ body: { newEmail }, headers: context.headers });
    }
    return loadUser(context, userId);
  };

  fields.verifyMagicLink.resolve = async (_parent: unknown, args: { token: string }, context: Context) => {
    throttle(context, AuthFlow.VerifyMagicLink);
    // A used, expired or made-up token is answered with a redirect to an error
    // URL, which arrives here as a thrown response. Every failure but one means
    // the same thing, and none of them is an expired session. The one is the
    // owner gate: a link for a new address, requested before someone else
    // became the owner.
    if (sendsMagicLinks(context.auth) === false) {
      throw badInput('Invalid or expired magic link');
    }
    const result = await context.auth.api
      .magicLinkVerify({ query: { token: args.token }, headers: new Headers() })
      .catch((error: unknown) => {
        if (isOwnerRefusal(error)) {
          throw forbidden(OWNER_EXISTS_MESSAGE);
        }
        return null;
      });
    if (result === null) {
      throw badInput('Invalid or expired magic link');
    }
    return { token: result.token, user: await loadUser(context, result.user.id) };
  };

  fields.verifyOneTimeToken.resolve = async (_parent: unknown, args: { token: string }, context: Context) => {
    throttle(context, AuthFlow.VerifyOneTimeToken);
    // Spent, expired and made-up tokens all throw, and all mean the same thing:
    // this sign-in has to be started again. None of them is an expired session.
    const result = await context.auth.api
      .verifyOidcSignIn({ body: { token: args.token }, headers: new Headers() })
      .catch(() => null);
    if (result === null) {
      throw badInput('Invalid or expired sign-in');
    }
    return { token: result.token, user: await loadUser(context, result.userId) };
  };

  fields.signOut.resolve = async (_parent: unknown, _args: unknown, context: Context) => {
    // better-auth reports success even with no session, so look first.
    const session = await context.auth.api.getSession({ headers: context.headers });
    if (session === null) {
      return false;
    }
    await context.auth.api.signOut({ headers: context.headers });
    return true;
  };

  return extendedSchema;
}
