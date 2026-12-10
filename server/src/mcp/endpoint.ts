import {
  createMcpHttpHandler,
  createMcpServer,
  currentNodeRequest,
  type McpHostHandler,
  type McpServerFactory,
  type NodeRequest,
} from '@cubicecho/mcp-host';
import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import type { Bucket } from '@cubicecho/s3-artifacts-mcp-db/schema';
import type { RateLimiter } from '@cubicecho/server-kit/rate-limit';
import express, { type Express, type Request, type Response } from 'express';
import { bucketLimitOf, reachesBucket } from '../api-keys/bucket-limit.ts';
import type { Auth } from '../auth/better-auth.ts';
import { API_KEY_PREFIX } from '../auth/better-auth.ts';
import { version } from '../core/config.ts';
import { type Context, UNKNOWN_IP } from '../core/context.ts';
import { HTTP_DEFAULTS, MCP_DEFAULTS } from '../core/defaults.ts';
import { errorMessage } from '../core/errors.ts';
import type { SecretBox } from '../core/secrets.ts';
import { HttpStatus } from '../core/wire.ts';
import type { DocumentMover } from '../documents/mover.ts';
import { publicOrigin } from '../http/origin.ts';
import type { StorageRegistry } from '../storage/registry.ts';
import { findMcpBucket } from './access.ts';
import { instructionsFor, MCP_SERVER_NAME, type McpDeps, registerTools } from './tools.ts';

// `/mcp/b/:slug`: one bucket's MCP endpoint, stateless, one server per request, on mcp-host's door, which serves
// modern clients per request and 2025-era ones without a session on the same URL. A client authenticates with one of
// the owner's API keys, never a session: not a cookie, not a session token, and nothing waives it, because the key is
// what says whose buckets these are. The key is checked first, so a caller without one learns nothing about which
// slugs exist (`server/discover` included); then a slug that names no bucket of the key's owner, one whose MCP switch
// is off, and one outside the key's limit, answer the same 404.

/** Where one bucket's endpoint is, by its slug. */
export const MCP_ROUTE = '/mcp/b/:slug';

/**
 * The path of a bucket's endpoint.
 *
 * @param slug - The bucket's slug.
 * @returns `/mcp/b/<slug>`.
 */
export function mcpPath(slug: string): string {
  return `/mcp/b/${encodeURIComponent(slug)}`;
}

/** What the MCP endpoint reads requests against. */
export interface McpEndpointDeps {
  db: DB;
  auth: Auth;
  limiter: RateLimiter;
  storage: StorageRegistry;
  mover: DocumentMover;
  secrets: SecretBox;
  fetch: typeof fetch;
}

/** JSON-RPC's code for a request the server will not serve; the SDK uses it for its own refusals. */
const JSON_RPC_SERVER_ERROR = -32_000;
/** An `Authorization` header carrying a bearer credential. */
const BEARER = /^Bearer\s+(.+)$/i;

const UNAUTHORIZED_MESSAGE = `Send one of the owner's API keys (Settings → API keys) as "Authorization: Bearer ${API_KEY_PREFIX}…" or "x-api-key".`;
const NOT_FOUND_MESSAGE = 'No bucket is shared over MCP at this address.';
const TOO_LARGE_MESSAGE =
  `The request is larger than this endpoint reads. upload_document takes at most ${MCP_DEFAULTS.inlineUploadBytes} ` +
  'bytes of text; send a larger file with create_upload.';

/**
 * The key a request carries, from `x-api-key` or `Authorization: Bearer`.
 *
 * @param req - The request.
 * @returns The key, or undefined when it carries none that looks like one. A cookie is never read.
 */
function keyOf(req: Request): string | undefined {
  const header = req.get('x-api-key') ?? req.get('authorization')?.match(BEARER)?.[1];
  const key = header?.trim();
  // A session token here is a mistake, not a credential: say so without asking better-auth.
  return key?.startsWith(API_KEY_PREFIX) ? key : undefined;
}

/** A key that was checked. */
interface VerifiedKey {
  id: string;
  /** Who it belongs to. */
  userId: string;
}

/**
 * Checks a key.
 *
 * @param auth - The auth instance, which checks the key and records its use.
 * @param key - The key as sent.
 * @returns The key and its owner, or null for a key that is unknown, revoked or expired.
 */
async function verifyKey(auth: Auth, key: string): Promise<VerifiedKey | null> {
  const { valid, key: verified } = await auth.api.verifyApiKey({ body: { key } });
  return valid && verified ? { id: verified.id, userId: verified.referenceId } : null;
}

/**
 * The bucket a key may reach at an endpoint.
 *
 * @param db - The database.
 * @param key - The key, already checked.
 * @param slug - The endpoint's slug.
 * @returns The bucket, or null when there is none to reach: `findMcpBucket`'s reasons, or the key's limit.
 */
async function reachableBucket(db: DB, key: VerifiedKey, slug: string): Promise<Bucket | null> {
  const [bucket, limit] = await Promise.all([findMcpBucket(db, key.userId, slug), bucketLimitOf(db, key.id)]);
  return bucket !== null && reachesBucket(limit, bucket.id) ? bucket : null;
}

/**
 * Answers a refusal as JSON-RPC, as the SDK answers its own.
 *
 * @param res - The response.
 * @param status - The HTTP status.
 * @param message - What the client is told.
 */
function refuse(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code: JSON_RPC_SERVER_ERROR, message }, id: null });
}

/** What the route resolved for each request it hands the door: the call's context, the key's owner and the bucket. */
const resolved = new WeakMap<NodeRequest, McpDeps>();

/**
 * What the route resolved for a request the door is serving.
 *
 * @param request - The Node request, from mcp-host.
 * @returns Its context, owner and bucket.
 * @throws {Error} When the request did not come through the route, which never happens on a mounted door.
 */
function resolvedFor(request: NodeRequest | undefined): McpDeps {
  const deps = request === undefined ? undefined : resolved.get(request);
  if (deps === undefined) {
    throw new Error('An MCP request reached the door without a resolved bucket.');
  }
  return deps;
}

/**
 * Builds the one MCP door every bucket's endpoint is served through. The route resolves the key and the bucket first
 * and hands them to the door through `resolved`; the door builds a server per request from them. Build it once, and
 * close it on shutdown, before the database.
 *
 * @returns The door, with `close()`.
 */
export function createMcpDoor(): McpHostHandler {
  /** One factory per set of instructions, which name the bucket and say whether it is writable. */
  const factories = new Map<string, McpServerFactory>();
  /**
   * The factory for a bucket, made on first use: mcp-host takes the instructions once per factory.
   *
   * @param bucket - The endpoint's bucket.
   * @returns The cached factory.
   */
  const factoryFor = (bucket: Bucket): McpServerFactory => {
    const instructions = instructionsFor(bucket);
    const cached = factories.get(instructions);
    if (cached !== undefined) {
      return cached;
    }
    const factory = createMcpServer({
      name: MCP_SERVER_NAME,
      version: version(),
      instructions,
      register: (server, { nodeRequest }) => registerTools(server, resolvedFor(nodeRequest)),
    });
    factories.set(instructions, factory);
    return factory;
  };
  return createMcpHttpHandler(
    (request) => factoryFor(resolvedFor(currentNodeRequest()).bucket)(request),
    { maxRequestBodyBytes: HTTP_DEFAULTS.mcpBodyLimitBytes },
    (error) => console.error(`[mcp] ${errorMessage(error)}`),
  );
}

/**
 * Mounts every bucket's endpoint on the app. Before the static handler, whose SPA fallback would answer it.
 *
 * @param app - The Express app.
 * @param deps - What a tool call's context is built from.
 * @param door - The door from `createMcpDoor`.
 */
export function mountMcp(app: Express, deps: McpEndpointDeps, door: McpHostHandler): void {
  const { db, auth } = deps;
  const parseJson = express.json({ limit: HTTP_DEFAULTS.mcpBodyLimitBytes });

  // `all`, not `post`: clients also send GET and DELETE, and the door answers both itself (405 on a stateless door)
  // rather than Express's HTML 404.
  app.all(
    MCP_ROUTE,
    (req, res, next) => {
      parseJson(req, res, (error?: unknown) => {
        if (error === undefined) {
          next();
          return;
        }
        const isTooLarge = error instanceof Error && 'type' in error && error.type === 'entity.too.large';
        if (isTooLarge) {
          refuse(res, HttpStatus.PayloadTooLarge, TOO_LARGE_MESSAGE);
          return;
        }
        refuse(res, HttpStatus.BadRequest, 'The request body is not JSON.');
      });
    },
    async (req, res) => {
      const sent = keyOf(req);
      const key = sent === undefined ? null : await verifyKey(auth, sent);
      if (key === null) {
        refuse(res, HttpStatus.Unauthorized, UNAUTHORIZED_MESSAGE);
        return;
      }
      const { userId } = key;
      const bucket = await reachableBucket(db, key, String(req.params.slug));
      if (bucket === null) {
        refuse(res, HttpStatus.NotFound, NOT_FOUND_MESSAGE);
        return;
      }
      const ctx: Context = {
        ...deps,
        // Express's view of the client address, which honors `trust proxy`.
        ip: req.ip ?? UNKNOWN_IP,
        userId,
        origin: publicOrigin(req),
        // No tool reads the request's headers, and the key in them goes no further than here.
        headers: new Headers(),
      };
      resolved.set(req, { ctx, userId, bucket });
      try {
        await door(req, res);
      } catch (error) {
        console.error(`[mcp] ${req.method} ${mcpPath(bucket.slug)}: ${errorMessage(error)}`);
        if (res.headersSent === false) {
          refuse(res, HttpStatus.InternalServerError, 'The server failed to answer.');
        }
      }
    },
  );
}
