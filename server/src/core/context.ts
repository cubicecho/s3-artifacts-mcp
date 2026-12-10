import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import type { RateLimiter } from '@cubicecho/server-kit/rate-limit';
import type { Auth } from '../auth/better-auth.ts';
import type { DocumentMover } from '../documents/mover.ts';
import type { StorageRegistry } from '../storage/registry.ts';
import type { SecretBox } from './secrets.ts';

/** `Context.ip` when Express gave no address, as when a test runs an operation in-process. */
export const UNKNOWN_IP = 'unknown';

/**
 * What every resolver — generated or hand-written — is handed. `userId` is the
 * only thing that says who the caller is: it comes from the request's session
 * and nothing downstream may take it from an argument.
 */
export interface Context {
  db: DB;
  /** The better-auth instance; the auth resolvers call `ctx.auth.api.*`. Built once, at boot. */
  auth: Auth;
  /** Sign-in throttle; the auth mutations call it. */
  limiter: RateLimiter;
  /** Client address, for rate-limit keys. Never an identity. */
  ip: string;
  /** Signed-in user, or null. Resolvers call requireAuth(ctx) rather than reading this. */
  userId: string | null;
  /**
   * Where the caller reached this instance: `APP_URL`, or the request's own scheme and host.
   * Links and redirect URIs handed back to the caller are built from it.
   */
  origin: string;
  /** Request headers; sign-out needs them to find the session. */
  headers: Headers;
  /** Every bucket's storage. A bucket write calls `invalidate` on it. */
  storage: StorageRegistry;
  /** Moves documents between buckets, after the request that asked has been answered. */
  mover: DocumentMover;
  /** Seals and opens stored credentials, such as a bucket's secret key. */
  secrets: SecretBox;
  /** How the server makes an outbound request of its own, such as the bucket test opening a share link. */
  fetch: typeof fetch;
}
