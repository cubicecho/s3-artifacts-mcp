import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import { createStaticHandler } from '@cubicecho/server-kit/http';
import type { McpHostHandler } from '@cubicecho/server-kit/mcp';
import type { RateLimiter } from '@cubicecho/server-kit/rate-limit';
import express, { type Express } from 'express';
import type { Auth } from '../auth/better-auth.ts';
import { configuredArtifactOrigin, trustProxy } from '../core/config.ts';
import type { SecretBox } from '../core/secrets.ts';
import { HttpStatus } from '../core/wire.ts';
import { createArtifactRouter } from '../documents/artifact.ts';
import type { DocumentMover } from '../documents/mover.ts';
import { createGraphQLHandler } from '../graphql/handler.ts';
import { createMcpDoor, mountMcp } from '../mcp/endpoint.ts';
import type { StorageRegistry } from '../storage/registry.ts';
import { mountArtifacts } from './artifacts.ts';
import { mountContent } from './content.ts';
import { checkHealth } from './health.ts';
import { mountSso } from './sso.ts';

/** Where the liveness probe answers. */
export const HEALTH_PATH = '/healthz';

/** Everything the app is built from. Nothing is reached for globally, so a test hands in its own. */
export interface AppDeps {
  db: DB;
  /** The better-auth instance. Pairing a provider changes its rows, never the instance. */
  auth: Auth;
  limiter: RateLimiter;
  /** Every bucket's storage, built from the bucket rows. A test hands in one over in-memory storage. */
  storage: StorageRegistry;
  /** Moves documents between buckets in the background. */
  mover: DocumentMover;
  /** Seals and opens stored credentials, with a key derived from `BETTER_AUTH_SECRET`. */
  secrets: SecretBox;
  /** The server's own outbound requests. The global `fetch` unless a test hands in its own. */
  fetch?: typeof fetch;
  /** The built web client. Left out, the app serves the API alone. */
  staticDir?: string;
  /** The MCP door, built in index.ts so shutdown can close it. Left out, the app builds its own (tests). */
  mcp?: McpHostHandler;
}

/**
 * Builds the Express app without starting it.
 *
 * @param deps - The database, the auth instance, the sign-in limiter, the storage registry, the secret box, the
 *   outbound fetch, where the client is and the MCP door.
 * @returns The app, which the caller listens on. Nothing is opened or scheduled here.
 */
export function createApp({ staticDir, fetch: fetchUrl = fetch, mcp = createMcpDoor(), ...deps }: AppDeps): Express {
  const app = express();
  // Which proxy hops may set X-Forwarded-For. `req.ip` feeds the sign-in throttle.
  app.set('trust proxy', trustProxy());
  // First of all the routes: it keeps every one below off the content host.
  mountArtifacts(app, { origin: configuredArtifactOrigin(), routes: createArtifactRouter(deps) });
  const graphql = createGraphQLHandler({ ...deps, fetch: fetchUrl });

  // `all` rather than `use`: a mounted `use` strips the path from req.url, and
  // Yoga matches the request against `graphqlEndpoint` itself.
  app.all(graphql.graphqlEndpoint, (req, res) => graphql(req, res));
  // Before the static handler, whose fallback would answer 200 while the database is down.
  app.get(HEALTH_PATH, async (_req, res) => {
    const health = await checkHealth(deps.db);
    const status = health.ok ? HttpStatus.Ok : HttpStatus.ServiceUnavailable;
    res.status(status).json(health);
  });
  // Before the static handler and the /api 404 too: its SPA fallback would answer both paths with the app.
  mountSso(app, deps.auth);
  // A document's bytes, in and out, and a JSON 404 for the rest of /api.
  mountContent(app, deps);
  // Each bucket's MCP endpoint, before the static handler as well.
  mountMcp(app, { ...deps, fetch: fetchUrl }, mcp);
  if (staticDir !== undefined) {
    // The kit's default log is its consoleLogger, which looks console.error up per line and serializes the error
    // without the values it carried.
    app.use(createStaticHandler(staticDir));
  }
  return app;
}
