import { test, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startReference } from './reference.ts';
import { startServer } from '../server.ts';
import { blobSdk, connectionString } from '../compatibility/adapter/account.ts';

const compare = async (
  service: 'blob' | 'queue' | 'table',
  run: (port: number) => Promise<unknown>
) => {
  const results = [];
  for (const reference of [true, false]) {
    const path = await mkdtemp(resolve('build', 'compare-'));
    try {
      const server = reference
        ? await startReference(path, false, service)
        : await startServer(
            ...(service === 'blob' ? [] : ['--service', service])
          );
      try {
        results.push(await run(server.port));
      } finally {
        await server.stop();
      }
    } finally {
      await rm(path, { recursive: true });
    }
  }
  expect(results[1]).toEqual(results[0]);
};

test('Blob range bytes, headers, and error code match the reference', async () => {
  await compare('blob', async (port) => {
    const client = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(port)
    ).getContainerClient('differential');
    await client.create();
    const blob = client.getBlockBlobClient('dir/a');
    await blob.upload('abcdef', 6);
    const reply = await blob.download(1, 3);
    const parts = [];
    for await (const part of reply.readableStreamBody!)
      parts.push(Buffer.from(part));
    expect(reply.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(reply.date).toBeInstanceOf(Date);
    await blob.delete();
    const error = await blob.download().then(
      () => null,
      (e) => [e.statusCode, e.code]
    );
    return [
      reply._response.status,
      reply.contentRange,
      reply.contentLength,
      reply.blobType,
      Buffer.concat(parts).toString(),
      error,
    ];
  });
});
