import { buckets } from '@cubicecho/s3-artifacts-mcp-db/schema';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { API_KEY_PREFIX, type Auth } from '../../auth/better-auth.ts';
import { API_KEY_DEFAULTS } from '../../core/defaults.ts';
import { ErrorCode } from '../../core/errors.ts';
import {
  createClient,
  createTestAuth,
  createTestDb,
  createTestStorageDeps,
  createUser,
  insertBucket,
  type TestDb,
} from '../helpers.ts';

const CREATE = `
  mutation ($name: String!, $expiresInDays: Int, $bucketIds: [UUID!]) {
    createApiKey(name: $name, expiresInDays: $expiresInDays, bucketIds: $bucketIds) {
      key
      apiKey { id name start expiresAt lastUsedAt buckets { id name slug } }
    }
  }
`;
const LIST = '{ apiKeys { id name start } }';
const LIST_BUCKETS = '{ apiKeys { name buckets { slug } } }';
const REVOKE = 'mutation ($id: UUID!) { revokeApiKey(id: $id) }';

describe('API keys', () => {
  let db: TestDb;
  let auth: Auth;
  let userId: string;
  let otherId: string;

  beforeEach(async () => {
    db = await createTestDb();
    auth = createTestAuth(db).auth;
    userId = await createUser(db, 'owner@example.com');
    otherId = await createUser(db, 'other@example.com');
  });

  const client = () => createClient(db, userId, { auth });
  const other = () => createClient(db, otherId, { auth });

  it('makes a key shown once, which verifies as its owner’s, and lists it without the key', async () => {
    const { createApiKey } = await client().expectOk(CREATE, { name: '  Claude Code ' });
    expect(createApiKey.key.startsWith(API_KEY_PREFIX)).toBe(true);
    expect(createApiKey.apiKey).toMatchObject({ name: 'Claude Code', expiresAt: null, lastUsedAt: null });
    expect(createApiKey.key.startsWith(createApiKey.apiKey.start)).toBe(true);

    const verified = await auth.api.verifyApiKey({ body: { key: createApiKey.key } });
    expect(verified.key?.referenceId).toBe(userId);

    const { apiKeys } = await client().expectOk(LIST);
    expect(apiKeys).toEqual([{ id: createApiKey.apiKey.id, name: 'Claude Code', start: createApiKey.apiKey.start }]);
    expect((await other().expectOk(LIST)).apiKeys).toEqual([]);
  });

  it('sets an expiry in days', async () => {
    const { createApiKey } = await client().expectOk(CREATE, { name: 'Short', expiresInDays: 30 });
    const days = (new Date(createApiKey.apiKey.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
  });

  it.each([
    ['an empty name', { name: '  ' }],
    ['a name that is too long', { name: 'x'.repeat(61) }],
    ['an expiry under a day', { name: 'k', expiresInDays: 0 }],
  ])('refuses %s', async (_name, variables) => {
    expect((await client().expectError(CREATE, variables)).code).toBe(ErrorCode.BadUserInput);
  });

  it('revokes a key, after which it no longer verifies', async () => {
    const { createApiKey } = await client().expectOk(CREATE, { name: 'Gone' });
    expect(await client().expectOk(REVOKE, { id: createApiKey.apiKey.id })).toEqual({ revokeApiKey: true });
    const verified = await auth.api.verifyApiKey({ body: { key: createApiKey.key } });
    expect(verified.valid).toBe(false);
  });

  it('answers NOT_FOUND for someone else’s key, and leaves it working', async () => {
    const { createApiKey } = await client().expectOk(CREATE, { name: 'Mine' });
    expect((await other().expectError(REVOKE, { id: createApiKey.apiKey.id })).code).toBe(ErrorCode.NotFound);
    expect((await auth.api.verifyApiKey({ body: { key: createApiKey.key } })).valid).toBe(true);
  });

  describe('limited to buckets', () => {
    let docsId: string;
    let theirsId: string;

    beforeEach(async () => {
      const { secrets } = createTestStorageDeps(db);
      docsId = await insertBucket(db, secrets, userId, { slug: 'docs', bucket: 'docs' });
      await insertBucket(db, secrets, userId, { slug: 'notes', bucket: 'notes' });
      theirsId = await insertBucket(db, secrets, otherId, { slug: 'theirs', bucket: 'theirs' });
    });

    it('reaches every bucket when none are named', async () => {
      const left = await client().expectOk(CREATE, { name: 'Out' });
      const nulled = await client().expectOk(CREATE, { name: 'Null', bucketIds: null });
      expect(left.createApiKey.apiKey.buckets).toBeNull();
      expect(nulled.createApiKey.apiKey.buckets).toBeNull();
    });

    it('answers the buckets it was limited to, each once, when made and when listed', async () => {
      const { createApiKey } = await client().expectOk(CREATE, { name: 'Docs', bucketIds: [docsId, docsId] });
      expect(createApiKey.apiKey.buckets).toMatchObject([{ id: docsId, slug: 'docs' }]);
      expect((await client().expectOk(LIST_BUCKETS)).apiKeys).toEqual([{ name: 'Docs', buckets: [{ slug: 'docs' }] }]);
    });

    it('lists no buckets, rather than every bucket, once its own are deleted', async () => {
      await client().expectOk(CREATE, { name: 'Docs', bucketIds: [docsId] });
      await db.delete(buckets).where(eq(buckets.id, docsId));
      expect((await client().expectOk(LIST_BUCKETS)).apiKeys).toEqual([{ name: 'Docs', buckets: [] }]);
    });

    it('refuses none, too many, a missing bucket and someone else’s, and makes no key', async () => {
      const tooMany = Array.from({ length: API_KEY_DEFAULTS.maxBuckets + 1 }, () => crypto.randomUUID());
      const codeFor = async (bucketIds: string[]) =>
        (await client().expectError(CREATE, { name: 'k', bucketIds })).code;
      expect(await codeFor([])).toBe(ErrorCode.BadUserInput);
      expect(await codeFor(tooMany)).toBe(ErrorCode.BadUserInput);
      expect(await codeFor([docsId, crypto.randomUUID()])).toBe(ErrorCode.NotFound);
      expect(await codeFor([docsId, theirsId])).toBe(ErrorCode.NotFound);
      expect((await client().expectOk(LIST)).apiKeys).toEqual([]);
    });
  });

  it('needs a session for every field', async () => {
    const anonymous = createClient(db, null, { auth });
    expect((await anonymous.expectError(LIST)).code).toBe(ErrorCode.Unauthenticated);
    expect((await anonymous.expectError(CREATE, { name: 'k' })).code).toBe(ErrorCode.Unauthenticated);
  });
});
