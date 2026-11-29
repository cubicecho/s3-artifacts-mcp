import { AsyncLocalStorage } from 'node:async_hooks';
import { apiKey } from '@better-auth/api-key';
import { oidcPairingPlugins } from '@cubicecho/better-auth-oidc-pairing';
import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import { accounts, apikeys, sessions, ssoProviders, users, verifications } from '@cubicecho/s3-artifacts-mcp-db/schema';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { bearer, magicLink } from 'better-auth/plugins';
import { ensureAppSettings } from '../app-settings/app-settings.ts';
import { appUrl, authSecret, configuredAppUrl } from '../core/config.ts';
import { API_KEY_DEFAULTS, AUTH_DEFAULTS } from '../core/defaults.ts';
import { SECONDS_PER_MINUTE } from '../core/wire.ts';
import { mayChangeSignIn, openSetupWindow, refuseSecondUser } from './owner.ts';

// Sessions, magic links and OIDC sign-in, through better-auth. The GraphQL
// mutations in resolvers.ts call `auth.api` directly, and the bearer plugin is
// what lets a request carry its session as `Authorization: Bearer <token>`.
// The one exception is OIDC, whose two browser redirects http/sso.ts serves
// over HTTP, because a browser has to be sent somewhere.
//
// OIDC providers are @better-auth/sso rows, paired from a setup URL by
// @cubicecho/better-auth-oidc-pairing, so a pairing signs in at once: the
// instance is built once, at boot, and never rebuilt.

/** What delivering one magic link is given. */
export interface MagicLink {
  email: string;
  /** The link to the app's verify screen, with the token in its query. */
  url: string;
  token: string;
}

/** Overrides for tests. Production uses the defaults. */
export interface AuthOptions {
  /**
   * Signing secret.
   *
   * @defaultValue `authSecret()`
   */
  secret?: string;
  /**
   * Delivers a magic link. Tests pass a fake that captures it.
   *
   * @defaultValue `logMagicLink`
   */
  sendMagicLink?: (link: MagicLink) => Promise<void>;
  /**
   * When the server started, which opens the setup window (auth/owner.ts). `index.ts` passes the time it
   * captured at boot; a test passes one long ago to play an instance whose window has closed.
   *
   * @defaultValue now
   */
  startedAt?: Date;
}

/** Where `requestMagicLink` waits for the link its own call produced. */
interface LinkCapture {
  link: MagicLink | null;
  /** Where the caller reached the instance, so the link goes back there. */
  origin: string;
}

// `signInMagicLink` awaits `sendMagicLink` inline and returns nothing about the
// link, so the request that asked for one reads it back out of its own async
// context. A request never sees another's.
const linkCapture = new AsyncLocalStorage<LinkCapture>();

/** Where `@better-auth/sso`'s routes are, under better-auth's base path: its callback is one. */
const SSO_ROUTE_PREFIX = '/sso/';

/**
 * Whether an account is being made by an OIDC sign-in.
 *
 * @param context - The endpoint better-auth passes a database hook, or null outside one.
 * @returns True for `@better-auth/sso`'s callback, whose names the pairing plugin fills in.
 */
function isSsoSignIn(context: { path?: string } | null | undefined): boolean {
  return context?.path?.startsWith(SSO_ROUTE_PREFIX) ?? false;
}

/** What every API key starts with, so one pasted somewhere it should not be is recognisable. */
export const API_KEY_PREFIX = 's3a_';

/**
 * s3-artifacts-mcp ships no mail provider, so the console is the delivery channel.
 *
 * @param link - The link to deliver.
 */
async function logMagicLink(link: MagicLink): Promise<void> {
  console.log(`\n[auth] Magic link for ${link.email}:\n${link.url}\n`);
}

/**
 * Builds the better-auth instance.
 *
 * @param db - Database client.
 * @param [opts] - Test overrides.
 * @returns The auth instance.
 *
 * @remarks
 * Server code calls `auth.api.*`, and no REST routes are mounted. The return type is left
 * inferred: `Auth` is derived from it, because the plugins decide what `auth.api` has.
 */
export function createAuth(
  db: DB,
  { secret = authSecret(), sendMagicLink = logMagicLink, startedAt = new Date() }: AuthOptions = {},
) {
  const configuredUrl = configuredAppUrl();
  const dynamicBaseUrl = configuredUrl === null;
  const setupWindow = openSetupWindow(startedAt);

  const auth = betterAuth({
    // The rc drizzle instance is keyed by relations, so the adapter can't discover tables itself.
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema: {
        user: users,
        session: sessions,
        account: accounts,
        verification: verifications,
        apikey: apikeys,
        ssoProvider: ssoProviders,
      },
    }),
    secret,
    // With no APP_URL, better-auth takes its base URL from each request, so the
    // OIDC redirect URI is the address the browser used rather than localhost.
    // Any host is allowed: the provider only sends the browser back to a
    // redirect URI registered with it. Calls with no request (a magic link) get
    // the fallback, and build their own URL from the caller's origin anyway.
    baseURL: dynamicBaseUrl ? { allowedHosts: ['*'], protocol: 'auto', fallback: appUrl() } : appUrl(),
    advanced: {
      // Every id column is a uuid, and existing users keep theirs.
      database: { generateId: 'uuid' },
      // Only the calls that build a URL depend on the base URL: the two redirects in
      // http/sso.ts, and pairing (sso/resolvers.ts), which registers the redirect URI.
      // Both write these two headers themselves from the origin Express resolved under
      // `trust proxy` (http/forwarded.ts), after dropping whatever the client sent.
      trustedProxyHeaders: dynamicBaseUrl,
      // Secure cookies only for an https APP_URL. Left to itself, better-auth
      // makes them Secure whenever NODE_ENV is production and the base URL is
      // per request, and a browser drops a Secure cookie over plain http: the
      // OIDC state cookie never comes back and every sign-in is state_mismatch.
      // The only cookie that matters here is that one; sessions are bearer tokens.
      useSecureCookies: configuredUrl?.startsWith('https://') ?? false,
    },
    // Sessions stay in the `sessions` table: no secondaryStorage, so a restart signs nobody out.
    // Every way an account is made (a link, SECURE_LOCAL_NET, OIDC) goes through
    // better-auth's adapter, so this is the one place a second account is refused.
    databaseHooks: {
      user: {
        create: {
          before: async (user, context) => {
            await refuseSecondUser(db);
            // An OIDC sign-in's blank name is the pairing plugin's to fill in, just after the
            // account is made: `name`, else `preferred_username`, else the address's local part.
            // Filled here first, the provider's username would be lost.
            if (isSsoSignIn(context)) {
              return { data: user };
            }
            // A sign-in by link asks for no name, so the account takes the address's local part.
            const hasName = typeof user.name === 'string' && user.name.trim() !== '';
            return hasName ? { data: user } : { data: { ...user, name: user.email.split('@')[0] ?? '' } };
          },
          after: async (user) => {
            await ensureAppSettings(db, user.id);
          },
        },
      },
    },
    // Where an OIDC callback goes when it cannot tell where the sign-in came
    // from (no state, or state that cannot be read): the login page, which says
    // so, rather than better-auth's own error page.
    onAPIError: { errorURL: `${appUrl()}/login` },
    plugins: [
      // bearer: mutations return the raw token, and clients send it back as `Authorization: Bearer`.
      bearer(),
      // OIDC providers, paired from a setup URL in the app. A sign-in ends on /auth/sso
      // with a one-time token, which the app spends over GraphQL (verifyOneTimeToken)
      // as /auth/verify spends a magic-link token, so the session never rides in a URL
      // or a cookie. An address a provider vouches for signs in to the account that
      // has it, even one this instance never checked itself (the plugin's default).
      ...oidcPairingPlugins({
        clientName: 's3-artifacts-mcp',
        canPair: ({ userId }) => mayChangeSignIn(db, userId, setupWindow),
        // Paths, taken on the address the browser came in on when there is no APP_URL.
        signedInURL: '/auth/sso',
        errorURL: '/login',
        settings: {
          handOffTokenTtlMinutes: AUTH_DEFAULTS.oneTimeTokenTtlMinutes,
          providerTimeoutMs: AUTH_DEFAULTS.oidcPairingTimeoutMs,
          providerName: AUTH_DEFAULTS.oidcName,
          maxPairedProviders: AUTH_DEFAULTS.oidcMaxProviders,
        },
      }),
      magicLink({
        // better-auth takes seconds.
        expiresIn: AUTH_DEFAULTS.magicLinkTtlMinutes * SECONDS_PER_MINUTE,
        storeToken: 'hashed',
        // Links go to the app's verify screen, which calls verifyMagicLink. The REST verify route isn't mounted.
        sendMagicLink: async ({ email, token }) => {
          const capture = linkCapture.getStore();
          const origin = capture?.origin ?? appUrl();
          const link = { email, token, url: `${origin}/auth/verify?token=${encodeURIComponent(token)}` };
          if (capture !== undefined) {
            capture.link = link;
          }
          await sendMagicLink(link);
        },
      }),
      // Keys for MCP clients, stored in Postgres so a restart does not disconnect every agent.
      // Minted only by settings' createApiKey, from a session.
      apiKey({
        defaultPrefix: API_KEY_PREFIX,
        startingCharactersConfig: { charactersLength: API_KEY_PREFIX.length + API_KEY_DEFAULTS.shownCharacters },
      }),
    ],
  });
  // The window travels with the instance whose `canPair` it decides, so what the login page is told
  // about it (sso/resolvers.ts) can never be another window than the one pairing is checked against.
  return Object.assign(auth, { setupWindow });
}

/** The better-auth instance as `createAuth` configures it, plugins included, and its setup window. */
export type Auth = ReturnType<typeof createAuth>;

/**
 * Sends a magic link and returns it.
 *
 * @param auth - The auth instance.
 * @param email - Normalized address.
 * @param [origin] - Where the caller reached the instance; the link points there.
 * @returns The link that was delivered, or null when none was. The caller decides whether it may be shown.
 *
 * @remarks
 * The first verified link on an empty instance creates its owner. Any other new address is
 * refused by the owner gate when its link is followed (auth/owner.ts).
 */
export async function requestMagicLink(auth: Auth, email: string, origin = appUrl()): Promise<MagicLink | null> {
  const capture: LinkCapture = { link: null, origin };
  await linkCapture.run(capture, () => auth.api.signInMagicLink({ body: { email }, headers: new Headers() }));
  return capture.link;
}
