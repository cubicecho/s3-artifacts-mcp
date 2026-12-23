import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEV_SECRET, PLACEHOLDER_SECRET } from '../../core/config.ts';
import { TEST_SECRET } from '../helpers.ts';

// Preflight exits the process, so each case runs it in a process of its own.

const PREFLIGHT = fileURLToPath(new URL('../../core/preflight.ts', import.meta.url));

/** Everything preflight asks for, valid. */
const VALID_ENV = {
  DATABASE_URL: 'postgres://s3am:s3am@localhost:5432/s3am',
  NODE_ENV: 'production',
  BETTER_AUTH_SECRET: TEST_SECRET,
};

/**
 * Runs preflight alone under an environment.
 *
 * @param overrides - Variables that differ from `VALID_ENV`. An empty string unsets one.
 * @returns The exit status and what was printed to stderr.
 */
function runPreflight(overrides: Record<string, string> = {}): { status: number | null; stderr: string } {
  const env = { PATH: process.env.PATH ?? '', ...VALID_ENV, ...overrides };
  const { status, stderr } = spawnSync(process.execPath, [PREFLIGHT], { env, encoding: 'utf8' });
  return { status, stderr };
}

/** A process of its own that imports better-auth takes seconds on a busy machine. */
const SLOW_START_MS = 30_000;

describe('preflight', { timeout: SLOW_START_MS }, () => {
  it('passes a complete production environment', () => {
    expect(runPreflight()).toEqual({ status: 0, stderr: '' });
  });

  it('refuses to start without DATABASE_URL', () => {
    const { status, stderr } = runPreflight({ DATABASE_URL: '' });
    expect(status).toBe(1);
    expect(stderr).toContain('DATABASE_URL is required');
  });

  it.each([
    ['an unset secret', ''],
    ['a short secret', 'too-short'],
    ['the development secret', DEV_SECRET],
    ['the .env.example placeholder', PLACEHOLDER_SECRET],
  ])('refuses %s in production', (_label, secret) => {
    const { status, stderr } = runPreflight({ BETTER_AUTH_SECRET: secret });
    expect(status).toBe(1);
    expect(stderr).toContain('BETTER_AUTH_SECRET must be a random value');
  });

  it('says JWT_SECRET was renamed when it is still set', () => {
    const { stderr } = runPreflight({ BETTER_AUTH_SECRET: '', JWT_SECRET: TEST_SECRET });
    expect(stderr).toContain('JWT_SECRET is no longer read');
  });

  it('accepts any secret outside production', () => {
    expect(runPreflight({ NODE_ENV: 'development', BETTER_AUTH_SECRET: '' }).status).toBe(0);
  });

  it.each([
    ['a short setup code', { SETUP_CODE: 'short' }, /SETUP_CODE is shorter/],
    ['open setup at a public address', { OPEN_SETUP: 'true', APP_URL: 'https://docs.example.com' }, /OPEN_SETUP/],
    ['SMTP_URL with no APP_URL', { SMTP_URL: 'smtp://mail.example.com' }, /SMTP_URL needs APP_URL/],
    ['an SMTP_URL that is not one', { SMTP_URL: 'mail', APP_URL: 'https://docs.example.com' }, /not a URL/],
    ['an ARTIFACT_ORIGIN that is not a URL', { ARTIFACT_ORIGIN: 'pages.example.com' }, /ARTIFACT_ORIGIN must be/],
    ['an ARTIFACT_ORIGIN with a path', { ARTIFACT_ORIGIN: 'https://pages.example.com/a' }, /ARTIFACT_ORIGIN must be/],
    ['an ARTIFACT_ORIGIN with a query', { ARTIFACT_ORIGIN: 'https://pages.example.com?x' }, /ARTIFACT_ORIGIN must be/],
    [
      'an ARTIFACT_ORIGIN with credentials',
      { ARTIFACT_ORIGIN: 'https://u:p@pages.example.com' },
      /ARTIFACT_ORIGIN must be/,
    ],
    ['an ARTIFACT_ORIGIN of another scheme', { ARTIFACT_ORIGIN: 'ftp://pages.example.com' }, /ARTIFACT_ORIGIN must be/],
    [
      "an ARTIFACT_ORIGIN on the app's own host",
      { ARTIFACT_ORIGIN: 'http://docs.example.com', APP_URL: 'https://docs.example.com' },
      /another host or port than APP_URL/,
    ],
  ])('refuses %s', (_label, overrides, message) => {
    const { status, stderr } = runPreflight(overrides);
    expect(status).toBe(1);
    expect(stderr).toMatch(message);
  });

  it.each([
    ['open setup on the LAN', { OPEN_SETUP: 'true', APP_URL: 'http://nas.local:3005' }],
    [
      'a code beside open setup at a public address',
      { SETUP_CODE: 'x'.repeat(16), OPEN_SETUP: 'true', APP_URL: 'https://docs.example.com' },
    ],
    ['an ARTIFACT_ORIGIN with a trailing slash', { ARTIFACT_ORIGIN: 'https://pages.example.com/' }],
    [
      "an ARTIFACT_ORIGIN on another port of the app's machine",
      { ARTIFACT_ORIGIN: 'http://nas.local:3006', APP_URL: 'http://nas.local:3005' },
    ],
    ['SMTP_URL with APP_URL', { SMTP_URL: 'smtps://u:p@mail.example.com:465', APP_URL: 'https://docs.example.com' }],
  ])('accepts %s', (_label, overrides) => {
    expect(runPreflight(overrides)).toEqual({ status: 0, stderr: '' });
  });

  it.each(['SECURE_LOCAL_NET', 'EXPOSE_MAGIC_LINK'])('says what to do instead of %s, and starts', (name) => {
    const { status, stderr } = runPreflight({ [name]: 'true' });
    expect(status).toBe(0);
    expect(stderr).toContain(`${name} is no longer read`);
    expect(stderr).toContain('recover.ts');
    expect(runPreflight({ [name]: 'false' }).stderr).toBe('');
  });
});

// Preflight is only worth anything if it runs before the db package, which throws a stack trace at import when
// DATABASE_URL is missing. Each entry imports it first, followed by a blank line so Biome's import sort leaves it
// there. This asserts the outcome rather than the position: the db package's top-level await happens to make its
// throw asynchronous today, so preflight still wins from lower down, but nothing promises that.
describe('each entry point', { timeout: SLOW_START_MS }, () => {
  it.each(['index.ts', 'recover.ts'])('runs preflight before anything else in %s', (entry) => {
    const script = fileURLToPath(new URL(`../../${entry}`, import.meta.url));
    const env = { PATH: process.env.PATH ?? '' };

    const { status, stderr } = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });

    expect(status).toBe(1);
    expect(stderr).toMatch(/^\[preflight\] DATABASE_URL is required/);
  });
});
