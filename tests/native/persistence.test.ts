// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { appendFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { startServer } from '../server.ts';
import { blobSdk, connectionString } from '../compatibility/adapter/account.ts';

test('restart restores committed bytes and ignores an incomplete journal tail', async () => {
  const root = await mkdtemp('build/persist-');
  const start = async () => {
    const server = await startServer(
      '--location',
      root,
      '--durability',
      'group'
    );
    const service = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port),
      { retryOptions: { maxTries: 1 } }
    );
    const container = service.getContainerClient('persistent');
    return {
      ...server,
      container,
      blob: container.getBlockBlobClient('a/日 本#42'),
    };
  };
  const data = randomBytes(8 * 1024 * 1024 + 3);
  let server = await start();
  try {
    await server.container.create();
    await server.blob.upload(data, data.length);
    await expect(
      server.blob.upload('bad', 3, {
        blobHTTPHeaders: {
          blobContentMD5: createHash('md5').update('wrong').digest(),
        },
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    await server.stop();
    await appendFile(root + '/blob/metadata.journal', Buffer.from([4, 0, 0]));
    server = await start();
    expect((await server.blob.downloadToBuffer()).equals(data)).toBe(true);
    expect((await stat(root + '/blob/metadata.snapshot')).size).toBeGreaterThan(
      0
    );
    await server.container.delete();
    await server.stop();
    server = await start();
    expect(await server.container.exists()).toBe(false);
  } finally {
    await server.stop();
    await rm(root, { recursive: true });
  }
});
test('memory mode does not retain data after process exit', async () => {
  const first = await startServer();
  const container = (port: number) =>
    blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(port)
    ).getContainerClient('volatile');
  try {
    await container(first.port).create();
  } finally {
    await first.stop();
  }
  const second = await startServer();
  try {
    expect(await container(second.port).exists()).toBe(false);
  } finally {
    await second.stop();
  }
});
test('file extents stay pinned until snapshot removal and can then be reused', async () => {
  const root = await mkdtemp('build/reclaim-');
  const server = await startServer('--location', root);
  try {
    const client = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port)
    ).getContainerClient('reclaim');
    await client.create();
    const blob = client.getBlockBlobClient('file');
    const bytes = 128 * 1024;
    const write = async (byte: number) =>
      blob.upload(Buffer.alloc(bytes, byte), bytes);
    await write(1);
    const snap = blob.withSnapshot((await blob.createSnapshot()).snapshot!);
    await write(2);
    await write(3);
    expect((await snap.downloadToBuffer()).equals(Buffer.alloc(bytes, 1))).toBe(
      true
    );
    await snap.delete();
    for (let i = 4; i <= 9; i++) await write(i);
    expect((await blob.downloadToBuffer()).equals(Buffer.alloc(bytes, 9))).toBe(
      true
    );
    expect(
      (await stat(root + '/blob/extents/00000001.dat')).size
    ).toBeLessThanOrEqual(3 * bytes);
  } finally {
    await server.stop();
    await rm(root, { recursive: true });
  }
});
