import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { Readable } from 'node:stream';
import { DocumentStatus, documents } from '@cubicecho/s3-artifacts-mcp-db/schema';
import { createRateLimiter } from '@cubicecho/server-kit/rate-limit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SecretPurpose } from '../../core/secrets.ts';
import { BYTES_PER_MEBIBYTE, HttpStatus } from '../../core/wire.ts';
import { objectKeyFor } from '../../documents/keys.ts';
import { createApp } from '../../http/app.ts';
import { createStorageRegistry } from '../../storage/registry.ts';
import { createS3Storage } from '../../storage/s3.ts';
import {
  closeTestDb,
  createTestAuth,
  createTestDb,
  createTestStorageDeps,
  createUser,
  insertBucket,
  listen,
  portOf,
  type TestDb,
} from '../helpers.ts';

// `/a/:id` over a bucket of a real S3-compatible service: that the bytes, and a part of them, come through as they
// were stored. Skipped unless S3AM_IT_ENDPOINT is set.

const { S3AM_IT_ENDPOINT, S3AM_IT_BUCKET, S3AM_IT_ACCESS_KEY, S3AM_IT_SECRET_KEY, S3AM_IT_REGION } = process.env;
const isConfigured = (S3AM_IT_ENDPOINT ?? '') !== '';
const TIMEOUT_MS = 60_000;

describe.skipIf(isConfigured === false)('GET /a/:id over a real bucket', () => {
  const connection = {
    endpoint: S3AM_IT_ENDPOINT ?? null,
    publicEndpoint: null,
    region: S3AM_IT_REGION ?? 'us-east-1',
    bucket: S3AM_IT_BUCKET ?? 'artifacts',
    accessKeyId: S3AM_IT_ACCESS_KEY ?? '',
    forcePathStyle: true,
  };
  const secret = S3AM_IT_SECRET_KEY ?? '';
  const bucket = createS3Storage(connection, secret);
  const body = randomBytes(BYTES_PER_MEBIBYTE);
  const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
  const id = crypto.randomUUID();
  const objectKey = objectKeyFor(id, 'page.bin');
  let db: TestDb;
  let server: Server;
  let url: string;

  beforeAll(async () => {
    db = await createTestDb();
    const deps = createTestStorageDeps(db);
    const { secrets } = deps;
    const owner = await createUser(db, 'owner@example.com');
    const bucketId = await insertBucket(db, secrets, owner, {
      ...connection,
      secretAccessKeyEnc: secrets.seal(secret, SecretPurpose.BucketSecret),
    });
    const contentType = 'application/octet-stream';
    await bucket.uploadStream(objectKey, Readable.from([body]), { contentType, size: body.length });
    await db.insert(documents).values({
      id,
      userId: owner,
      bucketId,
      title: 'A page',
      filename: 'page.bin',
      objectKey,
      contentType,
      size: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
      status: DocumentStatus.Ready,
      shared: true,
    });
    const storage = createStorageRegistry({ db, secrets });
    server = await listen(
      createApp({ db, auth: createTestAuth(db).auth, limiter: createRateLimiter(), ...deps, storage }),
    );
    url = `http://127.0.0.1:${portOf(server)}/a/${id}`;
  }, TIMEOUT_MS);

  afterAll(async () => {
    await bucket.delete([objectKey]);
    await new Promise((resolve) => server.close(resolve));
    await closeTestDb(db);
  });

  it('sends the bytes that were stored', async () => {
    const response = await fetch(url);

    expect(response.status).toBe(HttpStatus.Ok);
    expect(response.headers.get('etag')).toBe(etag);
    expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true);
  });

  it('sends the part a Range asks for', async () => {
    const response = await fetch(url, { headers: { range: 'bytes=1000-1999' } });

    expect(response.status).toBe(HttpStatus.PartialContent);
    expect(Buffer.from(await response.arrayBuffer()).equals(body.subarray(1000, 2000))).toBe(true);
  });
});
