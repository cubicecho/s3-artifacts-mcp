import { GraphQLError } from 'graphql';
import { SsoSource } from '@/__generated__/graphql';
import { MS_PER_HOUR, MS_PER_MINUTE } from '@/consts';
import { clientId } from '@/lib/id';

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

/** The setup code the stories' instance takes. */
export const SETUP_CODE = 'a-code-someone-chose';
/** When the stories' open setup ends, while it is open: a while from now. */
export const OPEN_UNTIL = new Date(Date.now() + 10 * MS_PER_MINUTE).toISOString();
/** When the stories' open setup ended, once it has closed. */
export const CLOSED_AT = new Date(Date.now() - MS_PER_HOUR).toISOString();

/** Who is asking, which decides what the server lets them do and see. */
export const SsoCaller = {
  /** The owner, in Settings: may pair at any time. */
  Owner: 'owner',
  /** Anyone, on an instance with no owner, set up with the operator's SETUP_CODE. */
  NewInstance: 'new-instance',
  /** The same, with the code the server made up and logged. */
  NewWithLoggedCode: 'new-with-logged-code',
  /** Anyone, on an instance with no owner and OPEN_SETUP on. */
  OpenSetup: 'open-setup',
  /** The same, once its time is up. */
  SetupClosed: 'setup-closed',
  /** Anyone, on an instance that has an owner. */
  Stranger: 'stranger',
} as const;
/** One of the callers in `SsoCaller`. */
export type SsoCaller = (typeof SsoCaller)[keyof typeof SsoCaller];

/** How each caller's instance is set up. Null once it has an owner. */
const SETUPS = {
  [SsoCaller.Owner]: null,
  [SsoCaller.Stranger]: null,
  [SsoCaller.NewInstance]: { needsCode: true, codeIsInLog: false, endsAt: null },
  [SsoCaller.NewWithLoggedCode]: { needsCode: true, codeIsInLog: true, endsAt: null },
  [SsoCaller.OpenSetup]: { needsCode: false, codeIsInLog: false, endsAt: OPEN_UNTIL },
  [SsoCaller.SetupClosed]: { needsCode: false, codeIsInLog: false, endsAt: CLOSED_AT },
};

/** What a server is set up with beyond its providers. */
export interface SsoServerOptions {
  /** Who is asking. Defaults to the owner. */
  caller?: SsoCaller;
  /** What `pairSso` refuses with, instead of pairing. */
  pairError?: GraphQLError;
  /** Whether the instance can email sign-in links. Defaults to true. */
  canEmail?: boolean;
}

/**
 * A server holding providers, which `pairSso` and `unpairSso` change as the real one would.
 *
 * @param initial - The providers it starts with.
 * @param [options] - Who is asking, and a refusal for `pairSso`.
 * @returns Its resolvers, for `parameters.apolloClient.resolvers`.
 */
export function ssoServer(initial: readonly SsoProviderFixture[], options: SsoServerOptions = {}) {
  const { caller = SsoCaller.Owner, pairError, canEmail = true } = options;
  let providers = [...initial];
  let setup: (typeof SETUPS)[SsoCaller] = SETUPS[caller];
  const canPair = caller === SsoCaller.Owner || caller === SsoCaller.OpenSetup;

  /** Refuses a caller the gate would not let in. */
  const checkCode = (code: string | null | undefined) => {
    const isRefused = setup?.needsCode === true && code !== SETUP_CODE;
    if (isRefused) {
      throw new GraphQLError('That is not the setup code.', {
        extensions: { code: 'FORBIDDEN', reason: 'WRONG_SETUP_CODE' },
      });
    }
  };

  const ssoSetup = () => ({
    providers: providers.map((provider) => ({ ...provider, issuer: canPair ? provider.issuer : null })),
    canPair,
    maxProviders: MAX_PROVIDERS,
  });

  return {
    Query: {
      ssoSetup,
      authConfig: () => ({
        hasOwner: setup === null,
        magicLink: canEmail,
        setup,
        ssoProviders: providers.map(({ providerId, name }) => ({
          providerId,
          name,
          signInPath: `/api/auth/oidc-pairing/sign-in/${providerId}`,
        })),
      }),
    },
    Mutation: {
      setUp: (_parent: unknown, args: { email: string; code?: string | null }) => {
        checkCode(args.code);
        setup = null;
        return { token: 'a-new-session', user: { id: clientId(), email: args.email } };
      },
      pairSso: (_parent: unknown, args: { setupUrl: string; setupCode?: string | null }) => {
        checkCode(args.setupCode);
        if (pairError) {
          throw pairError;
        }
        const name = new URLSearchParams(new URL(args.setupUrl).hash.slice(1)).get('name') ?? 'SSO';
        providers = [...providers, pairedProvider(name)];
        return ssoSetup();
      },
      unpairSso: (_parent: unknown, args: { providerId: string }) => {
        providers = providers.filter((provider) => provider.providerId !== args.providerId);
        return ssoSetup();
      },
    },
  };
}
