// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { expect, test } from 'vitest';
import { startServer } from '../server.ts';
import { blobSdk, connectionString } from '../compatibility/adapter/account.ts';

test('read supports ETag lists and alternative date predicates, writes reject mixed conditions', async () => {
  const server = await startServer();
  try {
    const container = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('conditional');
    await container.create();
    const blob = container.getBlockBlobClient('data');
    const { etag, lastModified } = await blob.upload('abc', 3);
    expect(
      (
        await blob.getProperties({
          conditions: { ifMatch: '"different",' + etag },
        })
      ).etag
    ).toBe(etag);
    expect(
      (
        await blob.getProperties({
          conditions: { ifNoneMatch: etag, ifModifiedSince: new Date(0) },
        })
      ).etag
    ).toBe(etag);
    await expect(
      blob.getProperties({ conditions: { ifModifiedSince: lastModified } })
    ).rejects.toMatchObject({ statusCode: 304 });
    await expect(
      blob.upload('no', 2, {
        conditions: { ifMatch: etag, ifNoneMatch: '"different"' },
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'MultipleConditionHeadersNotSupported',
    });
    await expect(
      blob.upload('no', 2, { conditions: { ifMatch: '"different"' } })
    ).rejects.toMatchObject({ statusCode: 412 });
    await expect(
      container
        .getBlockBlobClient('missing')
        .getProperties({ conditions: { ifMatch: etag } })
    ).rejects.toMatchObject({ statusCode: 404 });
  } finally {
    await server.stop();
  }
});
