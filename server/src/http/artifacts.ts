import type { ErrorRequestHandler, Express, Request, Router } from 'express';
import { isHostOf } from '../core/config.ts';
import { ErrorCode, errorMessage } from '../core/errors.ts';
import { HttpStatus } from '../core/wire.ts';
import { artifactPolicy } from './artifact-policy.ts';
import { RouteError, sendRouteError } from './route-error.ts';

/** Everything under here is an artifact page, or a 404. */
export const ARTIFACT_PREFIX = '/a';

/** The one refusal every path on the wrong host gets, which doesn't say that the host was the reason. */
const NOT_FOUND = new RouteError(HttpStatus.NotFound, ErrorCode.NotFound, 'Not found.');

/** What every answer under `ARTIFACT_PREFIX` starts from, refusals included. A document's own policy adds the CDNs. */
const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-security-policy': artifactPolicy([]),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

/** What the split between the app's host and the content host is built from. */
export interface ArtifactMount {
  /** Where artifact pages are served (`ARTIFACT_ORIGIN`). Null when they share the app's address. */
  origin: string | null;
  /** Answers the paths under `ARTIFACT_PREFIX`, which it sees without the prefix. */
  routes: Router;
}

/**
 * Answers what a route failed on unexpectedly with a bare 500, which keeps `BASE_HEADERS`.
 *
 * @param error - What the route threw. It is logged, and the reader is told nothing of it.
 * @param _req - Unused.
 * @param res - The response.
 * @param next - Takes over when an answer has already started, and cuts it off.
 */
const answerFailure: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  console.error(`[artifacts] a page failed: ${errorMessage(error)}`);
  res.sendStatus(HttpStatus.InternalServerError);
};

/**
 * Mounts the artifact routes on the content host and refuses everything else there.
 *
 * @param app - The Express app, with `trust proxy` set.
 * @param mount - The content host and the routes it serves.
 *
 * @remarks
 * Must run before any other route is mounted: one mounted earlier answers on the content host too.
 */
export function mountArtifacts(app: Express, { origin, routes }: ArtifactMount): void {
  // `req.host` is the forwarded host only when `trust proxy` allows the hop that sent it.
  const isOnContentHost = (req: Request): boolean => origin !== null && isHostOf(origin, req.host);

  app.use(
    ARTIFACT_PREFIX,
    (req, res, next) => {
      res.set(BASE_HEADERS);
      const isOnAppHost = origin !== null && !isOnContentHost(req);
      if (isOnAppHost) {
        sendRouteError(res, NOT_FOUND);
        return;
      }
      next();
    },
    routes,
    (_req, res) => {
      sendRouteError(res, NOT_FOUND);
    },
  );
  app.use(ARTIFACT_PREFIX, answerFailure);
  app.use((req, res, next) => {
    if (isOnContentHost(req)) {
      sendRouteError(res, NOT_FOUND);
      return;
    }
    next();
  });
}
