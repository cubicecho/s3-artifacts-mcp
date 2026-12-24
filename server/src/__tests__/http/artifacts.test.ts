import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRateLimiter } from '@cubicecho/server-kit/rate-limit';
import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus } from '../../core/wire.ts';
import { createApp, HEALTH_PATH } from '../../http/app.ts';
import { artifactPolicy } from '../../http/artifact-policy.ts';
import { mountArtifacts } from '../../http/artifacts.ts';
import {
  closeTestDb,
  createTestAuth,
  createTestDb,
  createTestStorageDeps,
  listen,
  portOf,
  type TestDb,
} from '../helpers.ts';

const INDEX_HTML = '<!doctype html><title>s3-artifacts-mcp</title>';
const CONTENT_ORIGIN = 'https://pages.example.com';
const CONTENT_HOST = 'pages.example.com';
const APP_HOST = 'docs.example.com';
/** What the probe route answers with, standing in for an artifact page. */
const PAGE = 'an artifact page';

/** What a server answered. */
interface Answer {
  status: number | undefined;
  body: string;
}

/**
 * Sends a GET that names a host of its choosing, which `fetch` doesn't allow.
 *
 * @param server - The server to ask.
 * @param host - The `Host` header.
 * @param path - The path and query.
 * @param [headers] - Headers to add.
 * @returns The status and the body.
 */
function get(server: Server, host: string, path: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const sent = request(
      { host: '127.0.0.1', port: portOf(server), path, headers: { ...headers, host }, agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body }));
        res.on('error', reject);
      },
    );
    sent.on('error', reject);
    sent.end();
  });
}

/** One path of each kind the app answers, and its status for a caller who is not signed in. */
const APP_PATHS: [path: string, status: number][] = [
  ['/graphql?query=%7B__typename%7D', HttpStatus.Ok],
  [HEALTH_PATH, HttpStatus.Ok],
  ['/api/documents/0/content', HttpStatus.Unauthorized],
  ['/mcp/b/artifacts', HttpStatus.Unauthorized],
  ['/', HttpStatus.Ok],
  ['/documents/0', HttpStatus.Ok],
];

const NOT_FOUND: Answer = {
  status: HttpStatus.NotFound,
  body: JSON.stringify({ error: { code: ErrorCode.NotFound, message: 'Not found.' } }),
};

describe('createApp', () => {
  let staticDir: string;
  let db: TestDb;
  let split: Server;
  let shared: Server;

  /** Starts the real app with `ARTIFACT_ORIGIN` as given, which it reads once, as it is built. */
  async function start(artifactOrigin: string | undefined): Promise<Server> {
    vi.stubEnv('ARTIFACT_ORIGIN', artifactOrigin);
    const app = createApp({
      db,
      auth: createTestAuth(db).auth,
      limiter: createRateLimiter(),
      ...createTestStorageDeps(db),
      staticDir,
    });
    vi.unstubAllEnvs();
    return listen(app);
  }

  beforeAll(async () => {
    staticDir = await mkdtemp(join(tmpdir(), 's3am-artifacts-'));
    await writeFile(join(staticDir, 'index.html'), INDEX_HTML);
    db = await createTestDb();
    split = await start(CONTENT_ORIGIN);
    shared = await start(undefined);
  });

  afterAll(async () => {
    await Promise.all([split, shared].map((server) => new Promise((resolve) => server.close(resolve))));
    await rm(staticDir, { recursive: true, force: true });
    await closeTestDb(db);
  });

  it.each(APP_PATHS)('refuses %s on the content host', async (path) => {
    expect(await get(split, CONTENT_HOST, path)).toEqual(NOT_FOUND);
  });

  it.each(APP_PATHS)('still answers %s on the app host', async (path, status) => {
    expect((await get(split, APP_HOST, path)).status).toBe(status);
  });

  it.each(APP_PATHS)('answers %s on any host when no content host is set', async (path, status) => {
    expect((await get(shared, CONTENT_HOST, path)).status).toBe(status);
  });

  it.each(['/a', '/a/0', '/A/0'])('refuses %s on the app host, rather than answering with the client', async (path) => {
    expect(await get(split, APP_HOST, path)).toEqual(NOT_FOUND);
  });

  it('answers 404 for an unknown artifact on the content host', async () => {
    expect(await get(split, CONTENT_HOST, '/a/0')).toEqual(NOT_FOUND);
  });

  it('answers 404 for an unknown artifact when no content host is set, rather than the client', async () => {
    expect(await get(shared, APP_HOST, '/a/0')).toEqual(NOT_FOUND);
  });
});

describe('mountArtifacts', () => {
  const servers: Server[] = [];

  /** Starts a bare app whose one artifact route answers `PAGE`. */
  async function startProbe(origin: string | null, trustProxy = false): Promise<Server> {
    const app = express();
    app.set('trust proxy', trustProxy);
    const routes = express.Router();
    routes.get('/broken', () => {
      throw new Error('the database is down');
    });
    routes.get('/:id', (_req, res) => {
      res.send(PAGE);
    });
    mountArtifacts(app, { origin, routes });
    const server = await listen(app);
    servers.push(server);
    return server;
  }

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  it.each([
    ['the content host', CONTENT_ORIGIN, CONTENT_HOST],
    ['the content host in another case', CONTENT_ORIGIN, 'Pages.Example.COM'],
    ['the content host with its default port', CONTENT_ORIGIN, `${CONTENT_HOST}:443`],
    ['the content port', 'http://nas.local:3006', 'nas.local:3006'],
    ['any host when none is set', null, APP_HOST],
  ])('serves the artifact routes on %s', async (_label, origin, host) => {
    const server = await startProbe(origin);

    expect(await get(server, host, '/a/0')).toEqual({ status: HttpStatus.Ok, body: PAGE });
  });

  it.each([
    ['another host', CONTENT_ORIGIN, APP_HOST],
    ['another port of the content host', 'http://nas.local:3006', 'nas.local:3005'],
    ['a malformed host', CONTENT_ORIGIN, 'pages example'],
  ])('refuses the artifact routes on %s', async (_label, origin, host) => {
    const server = await startProbe(origin);

    expect(await get(server, host, '/a/0')).toEqual(NOT_FOUND);
  });

  it('answers 500 to a route that fails, walled off and naming no cause', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await fetch(`http://127.0.0.1:${portOf(await startProbe(null))}/a/broken`);

      expect(response.status).toBe(HttpStatus.InternalServerError);
      expect(await response.text()).toBe('Internal Server Error');
      expect(Object.fromEntries(response.headers)).toMatchObject({
        'content-security-policy': artifactPolicy([]),
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      expect(logged).toHaveBeenCalledExactlyOnceWith('[artifacts] a page failed: the database is down');
    } finally {
      logged.mockRestore();
    }
  });

  it('believes a forwarded host from a trusted hop', async () => {
    const server = await startProbe(CONTENT_ORIGIN, true);

    const answer = await get(server, APP_HOST, '/a/0', { 'x-forwarded-host': CONTENT_HOST });

    expect(answer.body).toBe(PAGE);
  });

  it('ignores a forwarded host from a hop it does not trust', async () => {
    const server = await startProbe(CONTENT_ORIGIN);

    const answer = await get(server, APP_HOST, '/a/0', { 'x-forwarded-host': CONTENT_HOST });

    expect(answer).toEqual(NOT_FOUND);
  });
});
