import {
  DeleteOutcome,
  OidcPairingErrorCode,
  PairingFailure,
  ProviderSource,
  type ProviderSummary,
} from '@cubicecho/better-auth-oidc-pairing';
import { isAPIError } from 'better-auth/api';
import { assertObjectType, extendSchema, type GraphQLSchema, parse } from 'graphql';
import { hasOwner } from '../auth/owner.ts';
import type { Context } from '../core/context.ts';
import { AUTH_DEFAULTS } from '../core/defaults.ts';
import { ErrorCode, withCode } from '../core/errors.ts';
import { forwardedHeaders } from '../http/forwarded.ts';
import { SSO_CALLBACK_PATH } from '../http/sso.ts';

// Pairing the instance with OIDC providers from the app: paste the setup URL a
// provider gave you, and its button appears on the login page at once. The work
// is @cubicecho/better-auth-oidc-pairing's, through `auth.api`; this is the app's
// GraphQL over it. Several providers may be paired, up to
// `AUTH_DEFAULTS.oidcMaxProviders`.
//
// Who may pair is `mayChangeSignIn` (auth/owner.ts), which the plugin asks: the
// owner at any time, or anyone while the instance has no owner, but only within
// the setup window that opens when the server starts.
//
// Pairing is the only way to configure a provider: there is no environment override.

const SSO_SDL = parse(`
  "Where a sign-in provider comes from."
  enum SsoSource {
    "Paired from a setup URL."
    PAIRED
    "Set in the server's environment, and changed only there."
    ENV
  }

  "An OIDC provider this instance signs in with, as someone setting sign-in up sees it."
  type SsoProviderSetup {
    "The provider's id: the last part of its sign-in and callback paths."
    providerId: String!
    "What its login button says: the name in the setup URL."
    name: String!
    source: SsoSource!
    "The provider's issuer URL. Only for a caller who may pair."
    issuer: String
    "The redirect URI it signs in through: its callback, on the origin the caller used."
    redirectUri: String!
  }

  "How sign-in through OIDC providers is set up, and whether the caller may change it."
  type SsoSetup {
    providers: [SsoProviderSetup!]!
    """
    Whether the caller may pair and unpair providers: the owner, or anyone while the instance has no owner
    and the setup window is open. False with no owner means the window has closed.
    """
    canPair: Boolean!
    "How many providers may be paired at once."
    maxProviders: Int!
    """
    While the instance has no owner: when pairing from the login page stops being allowed, a fixed time
    after the server started. Null once there is an owner, who may pair at any time.
    """
    setupWindowEndsAt: DateTime
  }

  extend type Query {
    "Readable signed out, so a new instance's login page can offer to set sign-in up."
    ssoSetup: SsoSetup!
  }

  extend type Mutation {
    """
    Pairs with the provider a setup URL names (\`<issuer>#setup=<token>&name=<name>\`), beside any already
    paired. Who may: see \`SsoSetup.canPair\`; FORBIDDEN otherwise, with \`extensions.reason\`
    SETUP_WINDOW_CLOSED when the instance has no owner and the window has closed. CONFLICT with reason
    ALREADY_PAIRED for an issuer paired already, or TOO_MANY_PROVIDERS at \`maxProviders\`. BAD_USER_INPUT or
    TOO_MANY_REQUESTS, with the pairing failure as \`extensions.reason\`, when the provider would not pair.
    """
    pairSso(setupUrl: String!): SsoSetup!
    """
    Deletes a provider's client at the provider and stops offering it on the login page. Same rule as
    pairSso. NOT_FOUND for an id no provider has; FORBIDDEN with reason SET_BY_ENVIRONMENT for the
    environment's provider.
    """
    unpairSso(providerId: String!): SsoSetup!
  }
`);

/** Where a provider came from. The GraphQL enum `SsoSource` has the same values. */
export const SsoSource = {
  Paired: 'PAIRED',
  Env: 'ENV',
} as const;
/** One of the values in `SsoSource`. */
export type SsoSource = (typeof SsoSource)[keyof typeof SsoSource];

/** `extensions.reason` on a FORBIDDEN pairing when the instance has no owner and the setup window has closed. */
export const SETUP_WINDOW_CLOSED = 'SETUP_WINDOW_CLOSED';

/** The plugin's sources, as the GraphQL enum names them. */
const SOURCES: Record<ProviderSource, SsoSource> = {
  [ProviderSource.Paired]: SsoSource.Paired,
  [ProviderSource.Env]: SsoSource.Env,
};

/** What deleting a client at the provider may say without it being worth a warning. */
const QUIET_OUTCOMES: readonly string[] = [DeleteOutcome.Removed, DeleteOutcome.AlreadyGone, DeleteOutcome.NotManaged];

/** The pairing failures a provider answered with, which say the setup URL or the provider was the trouble. */
const PAIRING_FAILURES: readonly string[] = Object.values(PairingFailure);

/** How the plugin's own refusals are answered, by its code. */
const REFUSAL_CODES: Partial<Record<string, ErrorCode>> = {
  [OidcPairingErrorCode.NotAllowed]: ErrorCode.Forbidden,
  [OidcPairingErrorCode.AlreadyPaired]: ErrorCode.Conflict,
  [OidcPairingErrorCode.TooManyProviders]: ErrorCode.Conflict,
  // About a row, so NOT_FOUND, as for any row that is not there.
  [OidcPairingErrorCode.NoSuchProvider]: ErrorCode.NotFound,
  // About the instance, not a row: changed in the environment, never here.
  [OidcPairingErrorCode.SetByEnvironment]: ErrorCode.Forbidden,
};

/** What a caller turned away is told while the instance has an owner. */
const OWNER_ONLY = 'Only the owner can change how people sign in.';
/** What a caller turned away is told when the instance has no owner and the setup window has closed. */
const WINDOW_CLOSED =
  'Sign-in can be set up here only in the first minutes after the server starts. Restart the server to pair ' +
  'from this page, or sign in by link (it is in the server log) and pair from Settings.';

/**
 * Lists the providers, and whether the caller may change them.
 *
 * @param ctx - The request.
 * @returns The plugin's answer for the caller's session.
 */
export async function listProviders(ctx: Context): Promise<{ canPair: boolean; providers: ProviderSummary[] }> {
  return ctx.auth.api.listOidcProviders({ headers: ctx.headers });
}

/**
 * Answers `SsoSetup` for the caller.
 *
 * @param ctx - The request.
 * @returns The providers, whether the caller may change them, and the setup window while there is no owner.
 */
async function ssoSetup(ctx: Context) {
  const { canPair, providers } = await listProviders(ctx);
  return {
    providers: providers.map((provider) => ({
      providerId: provider.providerId,
      name: provider.name,
      // A source this app does not know (a later plugin's) is listed as the environment's: fixed here.
      source: SOURCES[provider.source] ?? SsoSource.Env,
      issuer: provider.issuer,
      redirectUri: `${ctx.origin}${SSO_CALLBACK_PATH}/${encodeURIComponent(provider.providerId)}`,
    })),
    canPair,
    maxProviders: AUTH_DEFAULTS.oidcMaxProviders,
    setupWindowEndsAt: (await hasOwner(ctx.db)) ? null : ctx.auth.setupWindow.endsAt,
  };
}

/**
 * Turns the plugin's refusal into the app's error, with the plugin's code as `extensions.reason`.
 *
 * @param ctx - The request.
 * @param error - What the plugin threw.
 * @returns The error to throw.
 */
async function pairingError(ctx: Context, error: unknown): Promise<unknown> {
  if (isAPIError(error) === false) {
    return error;
  }
  const reason = typeof error.body?.code === 'string' ? error.body.code : undefined;
  const message = error.body?.message ?? error.message;
  if (reason === OidcPairingErrorCode.NotAllowed) {
    // With no owner, the only caller turned away is one who came after the window closed.
    return (await hasOwner(ctx.db))
      ? withCode(OWNER_ONLY, ErrorCode.Forbidden, { reason })
      : withCode(WINDOW_CLOSED, ErrorCode.Forbidden, { reason: SETUP_WINDOW_CLOSED });
  }
  const code = reason === undefined ? undefined : REFUSAL_CODES[reason];
  if (code !== undefined) {
    return withCode(message, code, { reason });
  }
  if (reason !== undefined && PAIRING_FAILURES.includes(reason)) {
    const isRateLimited = reason === PairingFailure.RateLimited;
    return withCode(message, isRateLimited ? ErrorCode.TooManyRequests : ErrorCode.BadUserInput, { reason });
  }
  return error;
}

/**
 * Adds `ssoSetup`, `pairSso` and `unpairSso` to the schema.
 *
 * @param schema - The schema, which must already have a Mutation type.
 * @returns The extended schema.
 */
export function applySsoExtension(schema: GraphQLSchema): GraphQLSchema {
  const extendedSchema = extendSchema(schema, SSO_SDL);
  const queries = assertObjectType(extendedSchema.getType('Query')).getFields();
  const mutations = assertObjectType(extendedSchema.getType('Mutation')).getFields();

  queries.ssoSetup.resolve = (_parent: unknown, _args: unknown, context: Context) => ssoSetup(context);

  mutations.pairSso.resolve = async (_parent: unknown, args: { setupUrl: string }, context: Context) => {
    try {
      // The redirect URI it registers is on the address the caller used, as the plugin reads it from these.
      await context.auth.api.pairOidcProvider({
        body: { setupUrl: args.setupUrl.trim() },
        headers: forwardedHeaders(context.origin, context.headers),
      });
    } catch (error) {
      throw await pairingError(context, error);
    }
    return ssoSetup(context);
  };

  mutations.unpairSso.resolve = async (_parent: unknown, args: { providerId: string }, context: Context) => {
    try {
      const { deletedAtProvider } = await context.auth.api.unpairOidcProvider({
        body: { providerId: args.providerId },
        headers: context.headers,
      });
      const isNoteworthy = QUIET_OUTCOMES.includes(deletedAtProvider) === false;
      if (isNoteworthy) {
        // Forgotten anyway; the provider's admin can remove the client on their side.
        console.warn(`[sso] the provider did not delete the client for ${args.providerId}: ${deletedAtProvider}`);
      }
    } catch (error) {
      throw await pairingError(context, error);
    }
    return ssoSetup(context);
  };

  return extendedSchema;
}
