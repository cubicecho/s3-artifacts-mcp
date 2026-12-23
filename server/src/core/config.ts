// Everything is read at call time so a test — or a reload — sees the current
// environment.

import { createRequire } from 'node:module';
import { DATABASE_DEFAULTS } from '@cubicecho/server-kit/db';
import { AUTH_DEFAULTS, HTTP_DEFAULTS } from './defaults.ts';

/** Signs sessions when `BETTER_AUTH_SECRET` is unset. Preflight refuses it in production. */
export const DEV_SECRET = 'dev-secret-change-in-production-0123456789';
/** The value `.env.example` ships, which preflight refuses in production. */
export const PLACEHOLDER_SECRET = 'change-me-to-a-long-random-string';
/** The `TRUST_PROXY` word for trusting no hop, as opposed to a hop count or a subnet list. */
const TRUST_PROXY_OFF = 'false';
/** The `TRUST_PROXY` word for trusting every hop. */
const TRUST_PROXY_ON = 'true';
/** A whole number of proxy hops. */
const HOP_COUNT = /^\d+$/;
/** What `NODE_ENV` is on a deployed instance. */
const PRODUCTION = 'production';

// The exception to "read at call time": this is stamped into the build, not
// configured. The root package.json is the one semantic-release bumps, and the
// Dockerfile copies it to /app alongside the workspaces — so `../../../` finds the
// released version in the image and the working tree's version in development.
const VERSION: string = (() => {
  try {
    return createRequire(import.meta.url)('../../../package.json').version || 'unknown';
  } catch {
    return 'unknown';
  }
})();

/**
 * Names the release this instance is running, for the settings screen and bug reports.
 *
 * @returns The version in the root package.json, or `unknown` when it cannot be read.
 */
export function version(): string {
  return VERSION;
}

/**
 * Reads a truthy env-var value.
 *
 * @param value - The variable as set, if it is. "1", "true" and "yes" count, in any case.
 * @returns false when unset or anything else.
 */
export function envFlag(value: string | undefined): boolean {
  return ['1', 'true', 'yes'].includes((value ?? '').trim().toLowerCase());
}

/** Falsy env-var values: "0", "false", "no" (case-insensitive). */
function envDisabled(value: string | undefined): boolean {
  return ['0', 'false', 'no'].includes((value ?? '').trim().toLowerCase());
}

/**
 * Reads a switch that has a default.
 *
 * @param value - The variable as set, if it is.
 * @param fallback - What the switch is when the variable says neither yes nor no.
 * @returns Whether the switch is on.
 */
function envSwitch(value: string | undefined, fallback: boolean): boolean {
  if (envFlag(value)) {
    return true;
  }
  return envDisabled(value) ? false : fallback;
}

/**
 * Reads a count or a size: a whole number above zero.
 *
 * @param value - The variable as set, if it is.
 * @param fallback - What to use when the variable is unset or is not a positive whole number.
 * @returns The number to use.
 *
 * @remarks
 * Every number configured here is a port or a millisecond count. A fraction is a typo in both.
 */
export function envPositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Whether this is a deployed instance rather than a development or test one.
 *
 * @returns true when `NODE_ENV` is `production`.
 */
export function isProduction(): boolean {
  return process.env.NODE_ENV === PRODUCTION;
}

/**
 * How long boot waits for Postgres before exiting.
 *
 * @returns `DB_CONNECT_TIMEOUT_MS`, or `DATABASE_DEFAULTS.connectTimeoutMs`, in milliseconds.
 */
export function dbConnectTimeoutMs(): number {
  return envPositiveInteger(process.env.DB_CONNECT_TIMEOUT_MS, DATABASE_DEFAULTS.connectTimeoutMs);
}

/**
 * Reads the Postgres connection string, which preflight has already refused to boot without.
 *
 * @returns `DATABASE_URL`, or an empty string when unset.
 */
export function databaseUrl(): string {
  return process.env.DATABASE_URL ?? '';
}

/**
 * Reads what better-auth signs sessions and hashes magic-link tokens with.
 *
 * @returns `BETTER_AUTH_SECRET`, or `DEV_SECRET` when unset.
 */
export function authSecret(): string {
  return process.env.BETTER_AUTH_SECRET || DEV_SECRET;
}

/**
 * Reads what Express trusts `X-Forwarded-For` from, which decides whose address `req.ip` is.
 *
 * @returns false or true, a hop count, or a subnet list passed through as written.
 *
 * @remarks
 * The sign-in throttle counts by `req.ip`: wrong, every client shares the proxy's address and
 * is locked out together.
 */
export function trustProxy(): boolean | number | string {
  const value = (process.env.TRUST_PROXY ?? '').trim();
  if (value === '') {
    return HTTP_DEFAULTS.trustProxy;
  }
  if (value === TRUST_PROXY_OFF) {
    return false;
  }
  if (value === TRUST_PROXY_ON) {
    return true;
  }
  return HOP_COUNT.test(value) ? Number(value) : value;
}

/**
 * Reads the code an instance with no owner is set up with.
 *
 * @returns `SETUP_CODE`, or an empty string when unset: the server then makes one up and logs it.
 */
export function setupCode(): string {
  return process.env.SETUP_CODE?.trim() ?? '';
}

/**
 * Whether anyone who can reach an instance with no owner may set it up, for a while after it starts.
 *
 * @returns `OPEN_SETUP`, or `AUTH_DEFAULTS.openSetup`.
 *
 * @remarks
 * Safe only where nobody else can reach the port: whoever gets there first owns the instance. It does nothing once
 * there is an owner, and `SETUP_CODE` wins over it.
 */
export function openSetup(): boolean {
  return envSwitch(process.env.OPEN_SETUP, AUTH_DEFAULTS.openSetup);
}

/**
 * Reads the mail server sign-in links are sent through.
 *
 * @returns `SMTP_URL`, or null when it is unset: the instance then emails no links.
 */
export function smtpUrl(): string | null {
  return process.env.SMTP_URL?.trim() || null;
}

/**
 * Reads who sign-in links are from.
 *
 * @returns `SMTP_FROM`, or an address at the host of `APP_URL`, which preflight requires beside `SMTP_URL`.
 */
export function smtpFrom(): string {
  return process.env.SMTP_FROM?.trim() || `s3-artifacts-mcp@${new URL(appUrl()).hostname}`;
}

/**
 * Reads the port the server listens on.
 *
 * @returns `PORT`, or `HTTP_DEFAULTS.port`.
 */
export function port(): number {
  return envPositiveInteger(process.env.PORT, HTTP_DEFAULTS.port);
}

/**
 * Reads where this instance is reached.
 *
 * @returns `APP_URL`, or this server's own origin on `localhost`.
 *
 * @remarks
 * In production the server serves the client itself, so its own origin is the right default,
 * but only for someone browsing from this machine. Set APP_URL to the address users actually
 * type: magic links are built from it, and a link to `localhost` is useless in an inbox.
 */
export function appUrl(): string {
  return configuredAppUrl() ?? `http://localhost:${port()}`;
}

/**
 * Reads `APP_URL` alone, with no fallback.
 *
 * @returns `APP_URL` without a trailing slash, or null when it is unset or empty.
 *
 * @remarks
 * Unset, a request is answered with the origin it came in on (http/origin.ts), which is what
 * the OIDC redirect URI has to be: the provider sends the browser back to exactly that address.
 */
export function configuredAppUrl(): string | null {
  // Same normalizing as configuredArtifactOrigin; share it when a third appears.
  const value = process.env.APP_URL?.trim().replace(/\/+$/, '');
  return value ? value : null;
}

/**
 * Reads where artifact pages are served.
 *
 * @returns `ARTIFACT_ORIGIN` without a trailing slash, or null when it is unset or empty: the pages then share the
 *   app's origin.
 */
export function configuredArtifactOrigin(): string | null {
  // Same normalizing as configuredAppUrl; share it when a third appears.
  const value = process.env.ARTIFACT_ORIGIN?.trim().replace(/\/+$/, '');
  return value ? value : null;
}

/**
 * Whether a `Host` value names an origin's host and port, ignoring case and the scheme's default port.
 *
 * @param origin - An http or https origin.
 * @param host - A host as a request sends it, with its port if it has one.
 * @returns false when they differ, or when either is malformed.
 */
export function isHostOf(origin: string, host: string): boolean {
  const expected = URL.parse(origin);
  return expected !== null && URL.parse(`${expected.protocol}//${host}`)?.host === expected.host;
}
