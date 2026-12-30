// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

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
    const blob = container.getBlockBlobClient('payload');
    await blob.upload('data', 4);
    expect(await sample()).toMatchObject({
      hash: { bytes: 4 },
      upload: { calls: 1, bytes: 4 },
      md5: { bytes: 4 },
      crc64: { bytes: 0 },
    });
    const url = await blob.generateSasUrl({
      permissions: blobSdk.BlobSASPermissions.parse('w'),
      expiresOn: new Date(Date.now() + 60000),
    });
    const put = (crc: string) =>
      fetch(url, {
        method: 'PUT',
        body: '123456789',
        headers: { 'x-ms-blob-type': 'BlockBlob', 'x-ms-content-crc64': crc },
      });
    expect((await put('AAAAAAAAAAA=')).status).toBe(400);
    expect((await blob.downloadToBuffer()).toString()).toBe('data');
    await sample();
    const valid = await put('iJh5CoYUi64=');
    expect(valid.status).toBe(201);
    expect(valid.headers.has('x-ms-content-crc64')).toBe(false);
    expect(await sample()).toMatchObject({
      md5: { bytes: 9 },
      crc64: { bytes: 9 },
    });
    expect(await sample()).toMatchObject({
      md5: { bytes: 0 },
      crc64: { bytes: 0 },
    });
  } finally {
    await server.stop();
  }
});

test.skipIf(process.env.FASRITE_WINE === '1')(
  'one plain HTTP send carries a small Blob response without affecting HEAD',
  async () => {
    const s = await startServer('--metrics');
    try {
      const sample = async () =>
        (
          await fetch('http://127.0.0.1:' + s.port + '/__fasrite/metrics')
        ).json();
      const c = blobSdk.BlobServiceClient.fromConnectionString(
        connectionString(s.port)
      ).getContainerClient('gather');
      await c.create();
      const blob = c.getBlockBlobClient('payload');
      await blob.upload('small', 5);
      await sample();
      const response = await blob.download();
      let body = '';
      for await (const part of response.readableStreamBody!) body += part;
      expect(body).toEqual('small');
      expect((await sample()).send.calls).toBe(1);
      expect((await blob.getProperties()).contentLength).toBe(5);
      expect((await sample()).send.calls).toBe(1);
    } finally {
      await s.stop();
    }
  }
);
