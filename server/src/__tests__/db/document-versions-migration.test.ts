import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The migrations that add versions, run over documents that were there before them.

const MIGRATIONS = resolve(import.meta.dirname, '../../../../db/drizzle');
/** The migration that adds the table. Everything before it is the database being upgraded. */
const FIRST_NEW = '20261223013841_document_versions';

const USER_ID = '00000000-0000-7000-8000-000000000001';
const BUCKET_ID = '00000000-0000-7000-8000-000000000002';
const CREATED_AT = '2026-11-19T12:00:00.000Z';

const UPLOADED = {
  id: '00000000-0000-7000-8000-00000000000a',
  object_key: 'a-report.pdf',
  size: 5_000_000_000,
  sha256: 'abc123',
  content_type: 'application/pdf',
  status: 'ready',
};
const SCANNED = {
  id: '00000000-0000-7000-8000-00000000000b',
  object_key: '2024/01/notes.md',
  size: 7,
  sha256: null,
  content_type: 'text/markdown',
  status: 'ready',
};
const PENDING = {
  id: '00000000-0000-7000-8000-00000000000c',
  object_key: 'c-big.iso',
  size: 9,
  sha256: null,
  content_type: 'application/octet-stream',
  status: 'pending_upload',
};

describe('the document versions migration', () => {
  const client = new PGlite('memory://');

  beforeAll(async () => {
    const migrations = readdirSync(MIGRATIONS).sort();
    const run = async (names: string[]): Promise<void> => {
      for (const name of names) {
        await client.exec(readFileSync(join(MIGRATIONS, name, 'migration.sql'), 'utf8'));
      }
    };
    const firstNew = migrations.indexOf(FIRST_NEW);
    expect(firstNew).toBeGreaterThan(0);
    await run(migrations.slice(0, firstNew));

    await client.query('INSERT INTO users (id, email) VALUES ($1, $2)', [USER_ID, 'owner@example.com']);
    await client.query(
      `INSERT INTO buckets (id, user_id, slug, name, provider, endpoint, region, bucket, access_key_id, secret_access_key_enc)
       VALUES ($1, $2, 'files', 'Files', 'rustfs', 'http://rustfs.test:9000', 'us-east-1', 'files', 'key', 'v1.sealed')`,
      [BUCKET_ID, USER_ID],
    );
    for (const { id, object_key, size, sha256, content_type, status } of [UPLOADED, SCANNED, PENDING]) {
      await client.query(
        `INSERT INTO documents (id, user_id, bucket_id, title, filename, object_key, size, sha256, content_type, status, created_at)
         VALUES ($1, $2, $3, 'A title', 'a-file', $4, $5, $6, $7, $8, $9)`,
        [id, USER_ID, BUCKET_ID, object_key, size, sha256, content_type, status, CREATED_AT],
      );
    }

    await run(migrations.slice(firstNew));
  });

  afterAll(() => client.close());

  it.each([
    ['an uploaded document', UPLOADED],
    ['a scanned document', SCANNED],
    ['a pending document', PENDING],
  ])('gives %s one version, at the key it already had', async (_what, document) => {
    const { rows } = await client.query('SELECT * FROM document_versions WHERE document_id = $1', [document.id]);
    expect(rows).toEqual([
      {
        id: expect.any(String),
        user_id: USER_ID,
        document_id: document.id,
        number: 1,
        object_key: document.object_key,
        size: document.size,
        sha256: document.sha256,
        content_type: document.content_type,
        label: null,
        created_by: 'owner',
        created_at: new Date(CREATED_AT),
        pruned_at: null,
      },
    ]);
  });

  it('makes version 1 live for the ready documents, and leaves the documents as they were otherwise', async () => {
    const { rows } = await client.query(
      `SELECT d.id, d.object_key, d.size, d.sha256, d.content_type, d.status, v.number AS live
       FROM documents d LEFT JOIN document_versions v ON v.id = d.live_version_id ORDER BY d.id`,
    );
    expect(rows).toEqual([
      { ...UPLOADED, live: 1 },
      { ...SCANNED, live: 1 },
      { ...PENDING, live: null },
    ]);
  });

  it('refuses to delete a live version by itself, and lets it go with its document or its owner', async () => {
    await expect(client.query('DELETE FROM document_versions WHERE document_id = $1', [UPLOADED.id])).rejects.toThrow(
      /documents_live_version_id/,
    );
    const left = async () => (await client.query('SELECT document_id FROM document_versions')).rows;
    await client.query('DELETE FROM documents WHERE id = $1', [UPLOADED.id]);
    expect(await left()).toHaveLength(2);
    await client.query('DELETE FROM users WHERE id = $1', [USER_ID]);
    expect(await left()).toEqual([]);
  });
});
