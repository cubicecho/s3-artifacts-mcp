import { describe, expect, it } from 'vitest';
import { createS3Storage } from '../../storage/s3.ts';
import type { BucketConnection } from '../../storage/storage.ts';

// Signing makes no request, so this runs with no bucket behind it. The presigner leaves `content-type` unsigned by
// default and signs `content-length` only when asked: without both in the signature, an MCP client's upload URL
// would take any type and any size.

const BUCKET: BucketConnection = {
  endpoint: 'http://storage.internal:9000',
  publicEndpoint: 'https://storage.example.com',
  region: 'us-east-1',
  bucket: 'artifacts',
  accessKeyId: 'AKIAEXAMPLE',
  forcePathStyle: true,
};

describe('presignPut', () => {
  it('signs the content type and the length', async () => {
    const storage = createS3Storage(BUCKET, 'secret');

    const url = await storage.presignPut('key.png', { contentType: 'image/png', size: 42, expiresInSeconds: 60 });

    const signed = new URL(url).searchParams.get('X-Amz-SignedHeaders')?.split(';');
    expect(signed).toEqual(expect.arrayContaining(['content-type', 'content-length']));
  });
});
