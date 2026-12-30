import { expect, test } from 'vitest';
import { startServer } from '../server.ts';
import { blobSdk, connectionString } from '../compatibility/adapter/account.ts';

test('benchmark counters isolate one upload between samples', async () => {
  const server = await startServer('--metrics');
  try {
    const sample = async () =>
      (
        await fetch('http://127.0.0.1:' + server.port + '/__fasrite/metrics')
      ).json();
    const container = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port)
    ).getContainerClient('profile');
    await container.create();
    await sample();
    await container.getBlockBlobClient('payload').upload('data', 4);
    expect(await sample()).toMatchObject({
      md5: { bytes: 4 },
      crc64: { bytes: 4 },
    });
    expect(await sample()).toMatchObject({
      md5: { bytes: 0 },
      crc64: { bytes: 0 },
    });
  } finally {
    await server.stop();
  }
});
