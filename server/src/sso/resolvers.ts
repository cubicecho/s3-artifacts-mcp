import { DeleteOutcome, type ProviderSummary } from '@cubicecho/better-auth-oidc-pairing';
import { isAPIError } from 'better-auth/api';
import { assertObjectType, extendSchema, type GraphQLSchema, parse } from 'graphql';
import type { Context } from '../core/context.ts';
import { badInput, conflict, ErrorCode, forbidden, withCode } from '../core/errors.ts';
import { forwardedHeaders } from '../http/forwarded.ts';
import { SSO_CALLBACK_PATH } from '../http/sso.ts';

// Pairing the instance with an OIDC provider from the app: paste the setup URL
// the provider gave you, and its button appears on the login page at once. The
// work is @cubicecho/better-auth-oidc-pairing's, through `auth.api`; this keeps
// the app's GraphQL as it was, with one provider at a time.
//
// Who may pair is `mayChangeSignIn` (auth/owner.ts), which the plugin asks: the
// owner, or anyone at all while the instance is brand new (no owner yet), so
// whoever installs it can set sign-in up from the login page.
//
// Pairing is the only way to configure a provider: there is no environment override.

const SSO_SDL = parse(`
  "Whether the instance has an OIDC provider."
  enum SsoSource {
    "Paired from a setup URL."
    PAIRED
    "There is none."
    NONE
  }

  "How sign-in through an OIDC provider is set up, and whether the caller may change it."
  type SsoSetup {
    source: SsoSource!
    "The provider's issuer URL. Only for a caller who may pair."
    issuer: String
    "What the login page's button calls the provider."
    name: String
    "Whether the caller may pair a provider, or disconnect the paired one."
    canPair: Boolean!
    """
    The paired provider's redirect URI: its callback on the origin the caller used. With none paired, the
    path every pairing's callback starts with.
    """
    redirectUri: String!
  }

  extend type Query {
    "Readable signed out, so a new instance's login page can offer to set sign-in up."
    ssoSetup: SsoSetup!
  }

  extend type Mutation {
    """
    Pairs with the provider a setup URL names (\`<issuer>#setup=<token>&name=<name>\`). The owner, or
    anyone on an instance with no owner yet. BAD_USER_INPUT or TOO_MANY_REQUESTS with
    \`extensions.reason\` when the provider would not pair.
    """
    pairSso(setupUrl: String!): SsoSetup!
    "Deletes the paired provider's client and stops offering it on the login page. Same rule as pairSso."
    unpairSso: SsoSetup!
  }
`);

/** Where the provider in use came from. The GraphQL enum `SsoSource` has the same values. */
export const SsoSource = {
  Paired: 'PAIRED',
  None: 'NONE',
} as const;
/** One of the values in `SsoSource`. */
export type SsoSource = (typeof SsoSource)[keyof typeof SsoSource];

/** What deleting a client at the provider may say without it being worth a warning. */
const QUIET_OUTCOMES: readonly string[] = [DeleteOutcome.Removed, DeleteOutcome.AlreadyGone, DeleteOutcome.NotManaged];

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
 * @returns The provider in use, if any, and whether the caller may change it.
 */
async function ssoSetup(ctx: Context) {
  const { canPair, providers } = await listProviders(ctx);
  const [provider] = providers;
  return {
    source: provider === undefined ? SsoSource.None : SsoSource.Paired,
    issuer: provider?.issuer ?? null,
    name: provider?.name ?? null,
    canPair,
    redirectUri: `${ctx.origin}${SSO_CALLBACK_PATH}${provider === undefined ? '' : `/${provider.providerId}`}`,
  };
}

/**
 * Turns the plugin's refusal into the app's error: the same codes the app has always answered, with the
 * plugin's reason as `extensions.reason`.
 *
 * @param error - What the plugin threw.
 * @returns The error to throw.
 */
function pairingError(error: unknown): unknown {
  if (isAPIError(error) === false) {
    return error;
  }
  const reason = typeof error.body?.code === 'string' ? error.body.code : undefined;
  const message = error.body?.message ?? error.message;
  if (error.status === 'FORBIDDEN') {
    return forbidden('Only the owner can change how people sign in.');
  }
  if (error.status === 'CONFLICT') {
    return conflict(message);
  }
  if (error.status === 'TOO_MANY_REQUESTS') {
    return withCode(message, ErrorCode.TooManyRequests, { reason });
  }
  return withCode(message, ErrorCode.BadUserInput, { reason });
}

/**
 * Refuses a caller who may not pair.
 *
 * @param ctx - The request.
 * @returns The providers, as the caller may see them.
 * @throws FORBIDDEN. This is about the instance, not a row, so it is not the NOT_FOUND a row would be.
 */
async function requirePairing(ctx: Context): Promise<ProviderSummary[]> {
  const { canPair, providers } = await listProviders(ctx);
  if (canPair === false) {
    throw forbidden('Only the owner can change how people sign in.');
  }
  return providers;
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
    const providers = await requirePairing(context);
    // The plugin keeps several; the app offers one, so a second is a decision to disconnect the first.
    if (providers.length > 0) {
      throw conflict('This instance is already paired with a provider. Disconnect it first.');
    }
    if (args.setupUrl.trim() === '') {
      throw badInput('Paste the setup URL your provider gave you.');
    }
    try {
      // The redirect URI it registers is on the address the caller used, as the plugin reads it from these.
      await context.auth.api.pairOidcProvider({
        body: { setupUrl: args.setupUrl },
        headers: forwardedHeaders(context.origin, context.headers),
      });
    } catch (error) {
      throw pairingError(error);
    }
    return ssoSetup(context);
  };

  mutations.unpairSso.resolve = async (_parent: unknown, _args: unknown, context: Context) => {
    const providers = await requirePairing(context);
    for (const provider of providers) {
      const { deletedAtProvider } = await context.auth.api.unpairOidcProvider({
        body: { providerId: provider.providerId },
        headers: context.headers,
      });
      const isNoteworthy = QUIET_OUTCOMES.includes(deletedAtProvider) === false;
      if (isNoteworthy) {
        // Forgotten anyway; the provider's admin can remove the client on their side.
        console.warn(`[sso] the provider did not delete the client for ${provider.providerId}: ${deletedAtProvider}`);
      }
    }
    return ssoSetup(context);
  };

  return extendedSchema;
}
