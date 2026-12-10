import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import type { RateLimiter } from '@cubicecho/server-kit/rate-limit';
import type { Request } from 'express';
import { createYoga, type YogaServerInstance } from 'graphql-yoga';
import type { Auth } from '../auth/better-auth.ts';
import { appUrl, isProduction } from '../core/config.ts';
import { type Context, UNKNOWN_IP } from '../core/context.ts';
import type { SecretBox } from '../core/secrets.ts';
import type { DocumentMover } from '../documents/mover.ts';
import { publicOrigin } from '../http/origin.ts';
import type { StorageRegistry } from '../storage/registry.ts';
import { createSchema } from './build-schema.ts';

/** What Express hands Yoga alongside the fetch Request. */
interface ServerContext {
  /** The Express request. Absent when a test calls `yoga.fetch`. */
  req?: Request;
}

/** What the GraphQL handler is built from, and hands every resolver on the context. */
export interface GraphQLOptions {
  db: DB;
  /** The auth instance, which resolves the session and is passed on to resolvers. */
  auth: Auth;
  limiter: RateLimiter;
  /** Every bucket's storage. */
  storage: StorageRegistry;
  /** Moves documents between buckets in the background. */
  mover: DocumentMover;
  /** Seals and opens stored credentials. */
  secrets: SecretBox;
  /** The server's own outbound requests. */
  fetch: typeof fetch;
}

/**
 * Builds the Yoga handler for `/graphql`, which resolves the session into each request's context.
 *
 * @param options - The database, the auth instance, the sign-in limiter, the storage registry, the mover, the secret
 *   box and the outbound fetch resolvers are handed.
 * @returns The Yoga instance, which Express calls as a request handler.
 */
export function createGraphQLHandler({
  db,
  auth,
  limiter,
  storage,
  mover,
  secrets,
  fetch,
}: GraphQLOptions): YogaServerInstance<ServerContext, Context> {
  const { schema } = createSchema(db);
  return createYoga<ServerContext, Context>({
    schema,
    graphqlEndpoint: '/graphql',
    graphiql: isProduction() === false,
    // Yoga answers CORS for every origin unless told not to. The client is served
    // from this origin, and in development Vite proxies /graphql to it.
    cors: false,
    context: async ({ request, req }): Promise<Context> => {
      const session = await auth.api.getSession({ headers: request.headers });
      return {
        db,
        auth,
        limiter,
        // Express's view of the client address, which honors `trust proxy`.
        ip: req?.ip ?? UNKNOWN_IP,
        userId: session?.user.id ?? null,
        origin: req === undefined ? appUrl() : publicOrigin(req),
        headers: request.headers,
        storage,
        mover,
        secrets,
        fetch,
      };
    },
  });
}
