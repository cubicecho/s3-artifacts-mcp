import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { DocumentStatus, documentMoves, documents, documentTags, tags } from '@cubicecho/s3-artifacts-mcp-db/schema';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UPLOAD_DEFAULTS } from '../../core/defaults.ts';
import { SecretPurpose } from '../../core/secrets.ts';
import { objectKeyFor } from '../../documents/keys.ts';
import { createDocumentMover } from '../../documents/mover.ts';
import { createStorageRegistry } from '../../storage/registry.ts';
import { createS3Storage } from '../../storage/s3.ts';
import {
  closeTestDb,
  createClient,
  createTestDb,
  createTestSecrets,
  createUser,
  insertBucket,
  type TestDb,
} from '../helpers.ts';

// A move between two buckets of a real S3-compatible service: that a body read from one is streamed into the other in
// parts, and that the old share link is dead. Skipped unless S3AM_IT_ENDPOINT is set, with S3AM_IT_BUCKET_2 naming
// the second bucket (`artifacts-2` on the dev RustFS).

const { S3AM_IT_ENDPOINT, S3AM_IT_BUCKET, S3AM_IT_BUCKET_2, S3AM_IT_ACCESS_KEY, S3AM_IT_SECRET_KEY, S3AM_IT_REGION } =
  process.env;
const isConfigured = (S3AM_IT_ENDPOINT ?? '') !== '';
const TIMEOUT_MS = 60_000;

describe.skipIf(isConfigured === false)('moving a document between two real buckets', () => {
  const connectionTo = (bucket: string) => ({
    endpoint: S3AM_IT_ENDPOINT ?? null,
    publicEndpoint: null,
    region: S3AM_IT_REGION ?? 'us-east-1',
    bucket,
    accessKeyId: S3AM_IT_ACCESS_KEY ?? '',
    forcePathStyle: true,
  });
  const secret = S3AM_IT_SECRET_KEY ?? '';
  const from = createS3Storage(connectionTo(S3AM_IT_BUCKET ?? 'artifacts'), secret);
  const to = createS3Storage(connectionTo(S3AM_IT_BUCKET_2 ?? 'artifacts-2'), secret);
  const secrets = createTestSecrets();
  const made = new Set<string>();
  let db: TestDb;

  beforeAll(async () => {
    db = await createTestDb();
  }, TIMEOUT_MS);

  afterAll(async () => {
    await from.delete([...made]);
    await to.delete([...made]);
    await closeTestDb(db);
  });

  it(
    'keeps the bytes, title and tags of a file larger than one part, and kills its share link',
    async () => {
      const owner = await createUser(db, 'owner@example.com');
      const storage = createStorageRegistry({ db, secrets });
      const mover = createDocumentMover({ db, storage });
      const sealed = secrets.seal(secret, SecretPurpose.BucketSecret);
      const bucketRow = (bucket: string) =>
        insertBucket(db, secrets, owner, { ...connectionTo(bucket), secretAccessKeyEnc: sealed });
      const fromId = await bucketRow(S3AM_IT_BUCKET ?? 'artifacts');
      const toId = await bucketRow(S3AM_IT_BUCKET_2 ?? 'artifacts-2');

      const body = randomBytes(UPLOAD_DEFAULTS.partSizeBytes * 2 + 1);
      const id = crypto.randomUUID();
      const oldKey = objectKeyFor(id, 'move.bin');
      made.add(oldKey);
      const contentType = 'application/octet-stream';
      await from.uploadStream(oldKey, Readable.from([body]), { contentType, size: body.length });
      await db.insert(documents).values({
        id,
        userId: owner,
        bucketId: fromId,
        title: 'A moved file',
        filename: 'move.bin',
        objectKey: oldKey,
        contentType,
        size: body.length,
        status: DocumentStatus.Ready,
      });
      const [tag] = await db.insert(tags).values({ userId: owner, name: 'kept', color: '#22c55e' }).returning();
      await db.insert(documentTags).values({ userId: owner, documentId: id, tagId: tag.id });

      const client = createClient(db, owner, { secrets, storage, mover });
      const { createShareLink: link } = await client.expectOk(
        'mutation ($id: UUID!) { createShareLink(documentId: $id, permission: download, expiresInHours: 1) { url } }',
        { id },
      );
      const before = await fetch(link.url);
      expect(before.ok).toBe(true);
      await before.body?.cancel();

      await client.expectOk('mutation ($id: UUID!, $to: UUID!) { moveDocument(id: $id, bucketId: $to) { id } }', {
        id,
        to: toId,
      });
      await mover.idle();

      const [row] = await db.select().from(documents).where(eq(documents.id, id));
      made.add(row.objectKey);
      expect(await db.select().from(documentMoves)).toEqual([]);
      expect(row).toMatchObject({
        bucketId: toId,
        title: 'A moved file',
        sha256: createHash('sha256').update(body).digest('hex'),
      });
      expect((await buffer(await to.getStream(row.objectKey))).equals(body)).toBe(true);
      expect(await to.head(row.objectKey)).toEqual({ size: body.length, contentType });
      expect(await from.head(oldKey)).toBeNull();
      expect((await fetch(link.url)).status).toBe(404);
      const after = await client.expectOk('{ documents { tags { name } shareLinks { state } } }');
      expect(after.documents).toEqual([{ tags: [{ name: 'kept' }], shareLinks: [{ state: 'revoked' }] }]);
    },
    TIMEOUT_MS,
  );
});
