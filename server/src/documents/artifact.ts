import type { DB } from '@cubicecho/s3-artifacts-mcp-db';
import express, { type ErrorRequestHandler, type Request, type Router } from 'express';
import { readAppSettings } from '../app-settings/app-settings.ts';
import { configuredArtifactOrigin } from '../core/config.ts';
import { ErrorCode } from '../core/errors.ts';
import { HttpStatus } from '../core/wire.ts';
import { artifactPolicy } from '../http/artifact-policy.ts';
import { ARTIFACT_PREFIX } from '../http/artifacts.ts';
import { RouteError, sendRouteError } from '../http/route-error.ts';
import type { StorageRegistry } from '../storage/registry.ts';
import { contentHeaders, createDocumentSender } from './download.ts';
import { findPublishedDocument } from './rows.ts';

// `GET /a/:id`: a published document at a link that never expires, streamed from its bucket through the
// server. It opens for anyone who has the id, with no session, key or token, until the owner unpublishes
// it. Every id that opens nothing falls through to the one 404 in http/artifacts.ts, so none of them
// says why.

/** Kept by the browser, but checked again on every load. */
const REVALIDATE = 'no-cache';
/** What marks a weak `ETag`, which `If-None-Match` compares as if it were strong. */
const WEAK_PREFIX = /^W\//;
/** The `If-None-Match` that every version matches. */
const ANY_VERSION = '*';

/** The refusal for a file its bucket will not give up, which tells an anonymous reader nothing about the bucket. */
const UNREADABLE = new RouteError(HttpStatus.BadGateway, ErrorCode.StorageError, 'The file could not be read.');

/** What the artifact route is built from. */
export interface ArtifactRouteDeps {
  db: DB;
  /** Every bucket's storage. */
  storage: StorageRegistry;
}

/**
 * The address a document's page is at while it is published.
 *
 * @param documentId - The document.
 * @param appOrigin - Where the caller reached the app, which serves the pages when there is no `ARTIFACT_ORIGIN`.
 * @returns `<origin>/a/<id>`, the same each time the document is published.
 */
export function artifactUrl(documentId: string, appOrigin: string): string {
  return `${configuredArtifactOrigin() ?? appOrigin}${ARTIFACT_PREFIX}/${documentId}`;
}

/**
 * Says whether the reader's copy, named by `If-None-Match`, is the current one (RFC 9110, section 13.1.2).
 *
 * @param req - The request. Its `Cache-Control` is ignored: `fetch` sends `no-cache` beside every `If-None-Match`.
 * @param etag - The document's `ETag`.
 * @returns Whether a 304 answers the request.
 */
function isReadersCopyCurrent(req: Request, etag: string): boolean {
  const named = req.headers['if-none-match']?.split(',').map((tag) => tag.trim().replace(WEAK_PREFIX, '')) ?? [];
  return named.includes(etag) || named.includes(ANY_VERSION);
}

/**
 * Picks the `Range` to honour. One guarded by an `If-Range` that names another version is dropped, so a resumed
 * download never joins two versions (RFC 9110, section 13.1.5).
 *
 * @param req - The request.
 * @param etag - The document's `ETag`, or null when it has none, which no `If-Range` matches.
 * @returns The header, or undefined to send the whole file.
 */
function rangeFor(req: Request, etag: string | null): string | undefined {
  const ifRange = req.headers['if-range'];
  const isSameVersion = ifRange === undefined || ifRange === etag;
  return isSameVersion ? req.headers.range : undefined;
}

/**
 * Passes on an id whose percent-encoding cannot be read as one that names nothing.
 *
 * @param error - What a route threw; anything but a `URIError` is passed on as it is.
 * @param _req - Unused.
 * @param _res - Unused.
 * @param next - Moves on to the 404, or to the error handler.
 */
const passMalformedId: ErrorRequestHandler = (error, _req, _res, next) => {
  next(error instanceof URIError ? undefined : error);
};

/**
 * Builds the routes under `/a`.
 *
 * @param deps - The database and the storage registry.
 * @returns The router, which sees the path without `/a`.
 *
 * @remarks
 * It leaves an id that opens nothing unanswered, for the 404 mounted after it.
 */
export function createArtifactRouter({ db, storage }: ArtifactRouteDeps): Router {
  const send = createDocumentSender(storage);
  const routes = express.Router();

  // Express answers HEAD with the GET route too.
  routes.get('/:id', async (req, res, next) => {
    const document = await findPublishedDocument(db, req.params.id);
    if (document === null) {
      next();
      return;
    }
    const { artifactCdnHosts } = await readAppSettings(db, document.userId);
    // Sent on a 304 too, which replaces the policy the browser stored with the page.
    const policy = { 'content-security-policy': artifactPolicy(artifactCdnHosts) };
    // A scanned file has no checksum, so nothing names its version.
    const etag = document.sha256 === null ? null : `"${document.sha256}"`;
    const isUnchanged = etag !== null && isReadersCopyCurrent(req, etag);
    if (isUnchanged) {
      res
        .status(HttpStatus.NotModified)
        .set({ ...policy, etag, 'cache-control': REVALIDATE })
        .end();
      return;
    }
    const headers = {
      ...contentHeaders(document, false),
      ...policy,
      'cache-control': REVALIDATE,
      // A sandboxed page's origin is anonymous, so even a file from its own host is cross-origin to it.
      'cross-origin-resource-policy': 'cross-origin',
      ...(etag === null ? {} : { etag }),
    };
    try {
      await send(req, res, { document, headers, range: rangeFor(req, etag) });
    } catch (error) {
      const isUnexpected = !(error instanceof RouteError);
      if (isUnexpected) {
        throw error;
      }
      const isMissing = error.status === HttpStatus.NotFound;
      if (isMissing) {
        next();
        return;
      }
      sendRouteError(res, UNREADABLE);
    }
  });
  routes.use(passMalformedId);
  return routes;
}
