import type { GraphQLError } from 'graphql';
import { SsoSource } from '@/__generated__/graphql';
import { MS_PER_HOUR, MS_PER_MINUTE } from '@/consts';

// OIDC providers as the server answers them, and a mock server whose pairSso and unpairSso
// really change them, for the login page's and Settings' stories. The mock executes against the
// real SDL, so a field the server renames fails the stories that use it.

/** A provider as `ssoSetup` lists it. */
export interface SsoProviderFixture {
  providerId: string;
  name: string;
  source: SsoSource;
  issuer: string | null;
  redirectUri: string;
}

/** How many providers the server allows, as `AUTH_DEFAULTS.oidcMaxProviders` has it. */
export const MAX_PROVIDERS = 5;

/** Where the stories' instance is. */
const ORIGIN = 'http://localhost:3005';

/**
 * A paired provider.
 *
 * @param name - What its button says, and its id.
 * @returns It, with an issuer named after it.
 */
export function pairedProvider(name: string): SsoProviderFixture {
  return {
    providerId: name,
    name,
    source: SsoSource.Paired,
    issuer: `https://${name}.example.com/oidc`,
    redirectUri: `${ORIGIN}/api/auth/sso/callback/${name}`,
  };
}

/** heautou, paired. */
export const HEAUTOU = pairedProvider('heautou');
/** Keycloak, paired beside it. */
export const KEYCLOAK = pairedProvider('keycloak');
/** A provider some other build wrote from the environment: listed, never unpaired from the app. */
export const ENV_PROVIDER: SsoProviderFixture = {
  providerId: 'oidc',
  name: 'Company SSO',
  source: SsoSource.Env,
  issuer: 'https://sso.example.com',
  redirectUri: `${ORIGIN}/api/auth/sso/callback/oidc`,
};
/** As many paired providers as the server allows. */
export const FULL = Array.from({ length: MAX_PROVIDERS }, (_, index) => pairedProvider(`provider-${index + 1}`));

/** When the stories' setup window ends, while it is open: a while from now. */
export const WINDOW_OPEN_UNTIL = new Date(Date.now() + 10 * MS_PER_MINUTE).toISOString();
/** When the stories' setup window ended, once it has closed. */
export const WINDOW_CLOSED_AT = new Date(Date.now() - MS_PER_HOUR).toISOString();

/** Who is asking, which decides what the server lets them do and see. */
export const SsoCaller = {
  /** The owner, in Settings: may pair at any time. */
  Owner: 'owner',
  /** Anyone, on an instance with no owner, inside the setup window. */
  NewInstance: 'new-instance',
  /** Anyone, on an instance with no owner, after the setup window closed. */
  WindowClosed: 'window-closed',
  /** Anyone, on an instance that has an owner. */
  Stranger: 'stranger',
} as const;
/** One of the callers in `SsoCaller`. */
export type SsoCaller = (typeof SsoCaller)[keyof typeof SsoCaller];

/** What a server is set up with beyond its providers. */
export interface SsoServerOptions {
  /** Who is asking. Defaults to the owner. */
  caller?: SsoCaller;
  /** What `pairSso` refuses with, instead of pairing. */
  pairError?: GraphQLError;
}

/**
 * A server holding providers, which `pairSso` and `unpairSso` change as the real one would.
 *
 * @param initial - The providers it starts with.
 * @param [options] - Who is asking, and a refusal for `pairSso`.
 * @returns Its resolvers, for `parameters.apolloClient.resolvers`.
 */
export function ssoServer(initial: readonly SsoProviderFixture[], options: SsoServerOptions = {}) {
  const { caller = SsoCaller.Owner, pairError } = options;
  let providers = [...initial];
  const canPair = caller === SsoCaller.Owner || caller === SsoCaller.NewInstance;
  const hasOwner = caller === SsoCaller.Owner || caller === SsoCaller.Stranger;
  const setupWindowEndsAt = hasOwner ? null : caller === SsoCaller.NewInstance ? WINDOW_OPEN_UNTIL : WINDOW_CLOSED_AT;

  const setup = () => ({
    providers: providers.map((provider) => ({ ...provider, issuer: canPair ? provider.issuer : null })),
    canPair,
    maxProviders: MAX_PROVIDERS,
    setupWindowEndsAt,
  });

  return {
    Query: {
      ssoSetup: setup,
      authConfig: () => ({
        hasOwner,
        secureLocalNet: false,
        magicLink: true,
        ssoProviders: providers.map(({ providerId, name }) => ({
          providerId,
          name,
          signInPath: `/api/auth/oidc-pairing/sign-in/${providerId}`,
        })),
      }),
    },
    Mutation: {
      pairSso: (_parent: unknown, args: { setupUrl: string }) => {
        if (pairError) {
          throw pairError;
        }
        const name = new URLSearchParams(new URL(args.setupUrl).hash.slice(1)).get('name') ?? 'SSO';
        providers = [...providers, pairedProvider(name)];
        return setup();
      },
      unpairSso: (_parent: unknown, args: { providerId: string }) => {
        providers = providers.filter((provider) => provider.providerId !== args.providerId);
        return setup();
      },
    },
  };
}
