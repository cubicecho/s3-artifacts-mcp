import { DeleteObjectCommand, DeleteObjectsCommand, type S3ClientConfig } from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createS3Storage } from '../../storage/s3.ts';
import type { BucketConnection } from '../../storage/storage.ts';

// SDK v3 adds CRC32 checksums to every PUT and checks them on every GET unless told otherwise, and DeleteObjects
// requires a body checksum. Backblaze B2 and older MinIO refuse those headers, so every client sends a checksum only
// when an operation requires one, and a single key is deleted with DeleteObject. Neither shows against RustFS or AWS,
// so the client is recorded here instead of reached.

const recorded = vi.hoisted(() => ({ configs: [] as unknown[], commands: [] as unknown[] }));

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('@aws-sdk/client-s3')>();

  /** An S3 client that keeps what it was built with and sent, and reaches no service. */
  class RecordingS3Client extends sdk.S3Client {
    /**
     * Builds the real client and records its config.
     *
     * @param config - What `createS3Storage` built the client with.
     */
    constructor(config: S3ClientConfig) {
      super(config);
      recorded.configs.push(config);
    }

    /**
     * Records a command instead of sending it.
     *
     * @param command - The command the storage sent.
     * @returns An empty response; no service is reached.
     */
    // biome-ignore lint/suspicious/noExplicitAny: matches the SDK's overloaded `send`, which a fake cannot name
    override send(command: any): Promise<any> {
      recorded.commands.push(command);
      return Promise.resolve({});
    }
  }

  return { ...sdk, S3Client: RecordingS3Client };
});

const BUCKET: BucketConnection = {
  endpoint: 'http://storage.internal:9000',
  publicEndpoint: 'https://storage.example.com',
  region: 'us-east-1',
  bucket: 'artifacts',
  accessKeyId: 'AKIAEXAMPLE',
  forcePathStyle: true,
};

beforeEach(() => {
  recorded.configs.length = 0;
  recorded.commands.length = 0;
});

describe('createS3Storage', () => {
  it('builds both clients to send and check checksums only when an operation requires them', () => {
    const onlyWhenRequired = expect.objectContaining({
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });

    createS3Storage(BUCKET, 'secret');

    // The server's client and the signer, since the bucket has a public endpoint of its own.
    expect(recorded.configs).toEqual([onlyWhenRequired, onlyWhenRequired]);
  });

  it('deletes a single key with DeleteObject', async () => {
    const storage = createS3Storage(BUCKET, 'secret');

    await storage.delete(['one']);

    expect(recorded.commands).toEqual([expect.any(DeleteObjectCommand)]);
  });

  it('deletes several keys with DeleteObjects', async () => {
    const storage = createS3Storage(BUCKET, 'secret');

    await storage.delete(['one', 'two']);

    expect(recorded.commands).toEqual([expect.any(DeleteObjectsCommand)]);
  });
});
