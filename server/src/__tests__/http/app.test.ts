import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRateLimiter } from '../../auth/rate-limit.ts';
import { version } from '../../core/config.ts';
import { ErrorCode } from '../../core/errors.ts';
import { HttpStatus } from '../../core/wire.ts';
import { createApp, HEALTH_PATH } from '../../http/app.ts';
import { checkHealth, DATABASE_UNREACHABLE } from '../../http/health.ts';
import { closeTestDb, createTestAuth, createTestDb, createTestStorageDeps, type TestDb } from '../helpers.ts';

// The real app over a real socket: what a resolver test cannot see is the
// routing around the schema — which path reaches Yoga, what the probe answers,
// and what a path nobody registered falls back to.

const INDEX_HTML = '<!doctype html><title>s3-artifacts-mcp</title>';
const BUNDLE = 'console.log("bundle")';
/** A file in the web root that the server may not read. */
const LOCKED_FILE = 'locked.txt';
/** Root reads a file whatever its mode, so it cannot play a server that is refused one. */
const isRoot = process.getuid?.() === 0;

describe('createApp', () => {
  let server: Server;
  let origin: string;
  let staticDir: string;
  let db: TestDb;

  /** Sends one GraphQL operation as an anonymous client. */
  async function post(query: string): Promise<Response> {
    return fetch(`${origin}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    });
  }

  beforeAll(async () => {
    staticDir = await mkdtemp(join(tmpdir(), 's3am-app-'));
    await mkdir(join(staticDir, 'assets'));
    await writeFile(join(staticDir, 'index.html'), INDEX_HTML);
    await writeFile(join(staticDir, 'assets', 'index-abc123.js'), BUNDLE);
    await writeFile(join(staticDir, LOCKED_FILE), 'locked');
    await chmod(join(staticDir, LOCKED_FILE), 0);

    db = await createTestDb();
    const app = createApp({
      db,
      auth: createTestAuth(db).auth,
      limiter: createRateLimiter(),
      ...createTestStorageDeps(db),
      staticDir,
    });
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('expected the test server to listen on a TCP port');
    }
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(staticDir, { recursive: true, force: true });
    await closeTestDb(db);
  });

  it('answers a query that needs no session', async () => {
    const response = await post('{ authConfig { magicLink hasOwner } }');

    expect(response.status).toBe(HttpStatus.Ok);
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    expect(body.data.authConfig).toEqual({ magicLink: true, hasOwner: false });
  });

  it('refuses a query that needs one, by code', async () => {
    const body = await (await post('{ me { id } }')).json();

    expect(body.errors[0].extensions.code).toBe(ErrorCode.Unauthenticated);
  });

  it('invites no other origin to read its answers', async () => {
    // The client is served from this origin, so nothing legitimate needs CORS,
    // and a wildcard would let any page a signed-in user visits read the API.
    const response = await fetch(`${origin}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://elsewhere.example' },
      body: JSON.stringify({ query: '{ authConfig { magicLink } }' }),
    });

    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('reports health with a database round trip, and the version it is running', async () => {
    const response = await fetch(`${origin}${HEALTH_PATH}`);

    expect(response.status).toBe(HttpStatus.Ok);
    expect(await response.json()).toEqual({ ok: true, version: version() });
  });

  it('serves a hashed bundle as immutable', async () => {
    const response = await fetch(`${origin}/assets/index-abc123.js`);

    expect(await response.text()).toBe(BUNDLE);
    expect(response.headers.get('cache-control')).toContain('immutable');
  });

  it('answers 404 for a hashed bundle that is gone, so no cache keeps the page under its name', async () => {
    const response = await fetch(`${origin}/assets/gone-123.js`);

    expect(response.status).toBe(HttpStatus.NotFound);
    expect(response.headers.get('cache-control')).toBeNull();
    expect(await response.text()).not.toBe(INDEX_HTML);
  });

  it.skipIf(isRoot)('answers 500 for a file it cannot read, logs why, and keeps serving', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refused = await fetch(`${origin}/${LOCKED_FILE}`);

      expect(refused.status).toBe(HttpStatus.InternalServerError);
      expect(logged).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ code: 'EACCES' }));
      const next = await fetch(`${origin}/`);
      expect(await next.text()).toBe(INDEX_HTML);
    } finally {
      logged.mockRestore();
    }
  });

  it('hands a path only the client knows to the client', async () => {
    const response = await fetch(`${origin}/auth/verify?token=abc`);

    expect(response.status).toBe(HttpStatus.Ok);
    expect(await response.text()).toBe(INDEX_HTML);
    expect(response.headers.get('cache-control')).toBe('no-cache');
  });

  it('answers a path that climbs out of the client folder with the client, not the file', async () => {
    const response = await fetch(`${origin}/..%2f..%2fetc%2fpasswd`);

    expect(await response.text()).toBe(INDEX_HTML);
  });
});

describe('checkHealth', () => {
  it('is not healthy when the database does not answer, and keeps the driver error to the log', async () => {
    const down = {
      execute: async () => {
        throw new Error('connection refused');
      },
    };

    expect(await checkHealth(down)).toEqual({ ok: false, version: version(), error: DATABASE_UNREACHABLE });
  });
});
