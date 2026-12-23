import type { Express, Request, Router } from 'express';
import { isHostOf } from '../core/config.ts';
import { ErrorCode } from '../core/errors.ts';
import { HttpStatus } from '../core/wire.ts';
import { RouteError, sendRouteError } from './route-error.ts';

/** Everything under here is an artifact page, or a 404. */
export const ARTIFACT_PREFIX = '/a';

/** The one refusal every path on the wrong host gets, which doesn't say that the host was the reason. */
const NOT_FOUND = new RouteError(HttpStatus.NotFound, ErrorCode.NotFound, 'Not found.');

/** What the split between the app's host and the content host is built from. */
export interface ArtifactMount {
  /** Where artifact pages are served (`ARTIFACT_ORIGIN`). Null when they share the app's address. */
  origin: string | null;
  /** Answers the paths under `ARTIFACT_PREFIX`, which it sees without the prefix. */
  routes: Router;
}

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
  app.use((req, res, next) => {
    if (isOnContentHost(req)) {
      sendRouteError(res, NOT_FOUND);
      return;
    }
    next();
  });
}
