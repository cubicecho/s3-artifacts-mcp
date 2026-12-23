// Environment checks that must run before anything opens a connection or signs a
// token. Imported for its side effects as the very first import of index.ts, so
// a misconfigured instance fails with a sentence rather than a stack trace.

import {
  configuredAppUrl,
  configuredArtifactOrigin,
  DEV_SECRET,
  envFlag,
  isHostOf,
  openSetup,
  PLACEHOLDER_SECRET,
  setupCode,
  smtpUrl,
} from './config.ts';
import { AUTH_DEFAULTS } from './defaults.ts';

function fatal(message: string): never {
  console.error(`[preflight] ${message}`);
  process.exit(1);
}

if (!process.env.DATABASE_URL) {
  fatal('DATABASE_URL is required. Copy .env.example to .env, then run `npm run db:up` for a local Postgres.');
}

if (process.env.NODE_ENV === 'production') {
  const secret = process.env.BETTER_AUTH_SECRET ?? '';
  const isKnownSecret = secret === DEV_SECRET || secret === PLACEHOLDER_SECRET;
  const isWeakSecret = secret.length < AUTH_DEFAULTS.minSecretLength || isKnownSecret;
  if (isWeakSecret) {
    // Sessions are signed with this and nothing else. A known or guessable secret
    // means anyone can mint a session for any account.
    const renamed = process.env.JWT_SECRET ? ' JWT_SECRET is no longer read: rename it.' : '';
    fatal(
      `BETTER_AUTH_SECRET must be a random value of at least ${AUTH_DEFAULTS.minSecretLength} characters in production. Generate one with \`openssl rand -hex 32\`.${renamed}`,
    );
  }
}

const isSetupConfigured = setupCode() !== '' || openSetup();
if (isSetupConfigured) {
  // Imported here: it brings all of better-auth, which a refusal above has no use for.
  const { setupProblem } = await import('@cubicecho/server-kit/auth');
  const problem = setupProblem({ code: setupCode(), open: openSetup(), appUrl: configuredAppUrl() });
  if (problem !== undefined) {
    fatal(problem);
  }
}

if (smtpUrl() !== null) {
  // With no APP_URL a link is built from the address a request named, which its sender chooses: a stranger could have
  // the owner emailed a link that hands the token to a server of theirs.
  if (configuredAppUrl() === null) {
    fatal('SMTP_URL needs APP_URL, the address emailed sign-in links point at.');
  }
  if (URL.canParse(smtpUrl() ?? '') === false) {
    fatal('SMTP_URL is not a URL, such as smtps://user:password@mail.example.com:465.');
  }
  // An optional dependency: the image has it, and an install with --omit=optional does not.
  await import('nodemailer').catch(() => {
    fatal(
      'SMTP_URL needs the optional package nodemailer, which is not installed. Run `npm install` without --omit=optional.',
    );
  });
}

const artifactOrigin = configuredArtifactOrigin();
if (artifactOrigin !== null) {
  const url = URL.parse(artifactOrigin);
  const isWebUrl = url?.protocol === 'http:' || url?.protocol === 'https:';
  // A path, a query or credentials would all show up in `href`.
  const isBareOrigin = isWebUrl && url.href === `${url.origin}/`;
  if (!isBareOrigin) {
    fatal('ARTIFACT_ORIGIN must be an http or https origin with no path, such as https://artifacts.example.com.');
  }
  // The content host answers 404 for the app, which would lock the owner out.
  const appHost = URL.parse(configuredAppUrl() ?? '')?.host;
  const isAppHost = appHost !== undefined && isHostOf(artifactOrigin, appHost);
  if (isAppHost) {
    fatal('ARTIFACT_ORIGIN must have another host or port than APP_URL: the app is not served on it.');
  }
}

for (const name of ['SECURE_LOCAL_NET', 'EXPOSE_MAGIC_LINK']) {
  if (envFlag(process.env[name])) {
    console.warn(
      `[preflight] ${name} is no longer read. Sign in through a provider, an emailed link (SMTP_URL) or a device that is signed in, or make a link with \`node server/src/recover.ts\`.`,
    );
  }
}
