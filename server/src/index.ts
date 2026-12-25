import './core/preflight.ts';

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDatabase, db } from '@cubicecho/s3-artifacts-mcp-db';
import { createSetupGate, sendsMagicLinks, setupNotice } from '@cubicecho/server-kit/auth';
import { DatabaseBootError, prepareDatabase } from '@cubicecho/server-kit/db';
import { createRateLimiter } from '@cubicecho/server-kit/rate-limit';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createAuth } from './auth/better-auth.ts';
import { hasOwner } from './auth/owner.ts';
import {
  appUrl,
  authSecret,
  configuredArtifactOrigin,
  databaseUrl,
  dbConnectTimeoutMs,
  isProduction,
  openSetup,
  port,
  setupCode,
} from './core/config.ts';
import { RATE_LIMIT_DEFAULTS } from './core/defaults.ts';
import { createSecretBox } from './core/secrets.ts';
import { createDocumentMover, startMoveRecovery } from './documents/mover.ts';
import { startSweeper } from './documents/sweep.ts';
import { createApp } from './http/app.ts';
import { stopOnSignals } from './http/shutdown.ts';
import { createMcpDoor } from './mcp/endpoint.ts';
import { createStorageRegistry } from './storage/registry.ts';

export type { Context } from './core/context.ts';

/** Every interface. The container's port mapping decides who can reach it. */
const LISTEN_HOST = '0.0.0.0';

// Captured first, before the database is waited for: an open setup closes a fixed time from here.
const startedAt = new Date();
const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = port();
const staticDir = join(__dirname, '../../app/dist');

// Before migrating, so a server that is too old is refused with nothing changed.
try {
  await prepareDatabase(db, {
    url: databaseUrl(),
    isProduction: isProduction(),
    connectTimeoutMs: dbConnectTimeoutMs(),
  });
} catch (error) {
  if (error instanceof DatabaseBootError) {
    console.error(`[db] ${error.message}`);
    process.exit(1);
  }
  throw error;
}

// Migrations run at boot so `docker compose up` on a fresh volume is the whole
// install. They are idempotent; a container restart is a no-op.
await migrate(db, { migrationsFolder: join(__dirname, '../../db/drizzle') });

const setupGate = createSetupGate({ code: setupCode(), open: openSetup(), startedAt });
const auth = createAuth(db, { setupGate });
// Building the instance reads nothing. The pairing plugin reads the providers table at its first request,
// so this one makes it now: a bad table stops the boot here, rather than surfacing on the first sign-in.
const { providers } = await auth.api.listOidcProviders({ headers: new Headers() });
const isUnowned = (await hasOwner(db)) === false;
const secrets = createSecretBox(authSecret());
const storage = createStorageRegistry({ db, secrets });
const mover = createDocumentMover({ db, storage });
const mcp = createMcpDoor();
const app = createApp({
  db,
  auth,
  limiter: createRateLimiter(RATE_LIMIT_DEFAULTS),
  storage,
  mover,
  secrets,
  staticDir,
  mcp,
});

const server = app.listen(PORT, LISTEN_HOST, () => {
  // APP_URL, not localhost: on a NAS the banner is the only place the operator
  // sees what the instance thinks its own address is, and a wrong one there is
  // the same wrong one that breaks their magic links.
  console.log(`[server] ready at ${appUrl()}`);
  console.log(`[server] GraphQL at ${appUrl()}/graphql`);
  if (configuredArtifactOrigin() === null) {
    console.warn(
      "[server] ARTIFACT_ORIGIN is not set: artifact pages share the app's origin. Give them a host of their own before you expose this instance.",
    );
  }
  if (isUnowned) {
    console.log(`[setup] ${setupNotice(setupGate)}`);
  } else if (providers.length === 0 && sendsMagicLinks(auth) === false) {
    console.log(
      '[auth] no sign-in provider and no SMTP_URL: sign in from a device that is signed in, or run `node server/src/recover.ts`',
    );
  }
});
// Unfinished uploads and versions past the owner's limit, swept on a timer that stops before the drain.
const sweeper = startSweeper({ db, storage });
// Moves a restart left part way, finished or undone now and looked for again on a timer.
const recovery = startMoveRecovery(mover);
stopOnSignals(server, {
  before: () => {
    sweeper.stop();
    recovery.stop();
    return mover.stop();
  },
  after: async () => {
    // In-flight MCP exchanges end before the database their tools use closes.
    await mcp.close();
    await closeDatabase();
  },
});
