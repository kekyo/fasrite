import { test, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { startServer } from '../server.ts';
import { blobSdk, connectionString } from '../compatibility/adapter/account.ts';

test('file listings include every acknowledged append blob seal', async () => {
  const path = await mkdtemp('build/seal-');
  const server = await startServer('--location', path);
  try {
    const container = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('sealed');
    await container.create();
    const names = ['abc', 'def', 'ghi'];
    await Promise.all(
      names.map(async (name) => {
        const blob = container.getAppendBlobClient(name);
        await blob.create();
        await blob.seal();
      })
    );
    const rows = [];
    for await (const row of container.listBlobsFlat())
      rows.push([row.name, row.properties.isSealed]);
    expect(rows).toEqual(names.map((name) => [name, true]));
  } finally {
    await server.stop();
    await rm(path, { recursive: true, force: true });
  }
});

for (const mode of ['memory', 'file']) {
  test(
    mode +
      ' supports block references, appends, sparse pages, snapshots and pagination',
    async () => {
      const path = await mkdtemp('build/blob-types-');
      const server = await startServer(
        ...(mode === 'file' ? ['--location', path] : [])
      );
      try {
        const client = blobSdk.BlobServiceClient.fromConnectionString(
          connectionString(server.port),
          { retryOptions: { maxTries: 1 } }
        );
        const container = client.getContainerClient('payloads');
        await container.create();
        const block = container.getBlockBlobClient('block');
        const ids = ['MQ==', 'Mg==', 'Mw=='];
        for (const [i, id] of ids.entries())
          await block.stageBlock(id, String(i + 1), 1);
        await block.commitBlockList([ids[2], ids[0], ids[1]]);
        expect((await block.downloadToBuffer()).toString()).toBe('312');
        const snapshot = await block.createSnapshot();
        await block.upload('new', 3);
        expect(
          (
            await block.withSnapshot(snapshot.snapshot!).downloadToBuffer()
          ).toString()
        ).toBe('312');
        const append = container.getAppendBlobClient('append');
        await append.create();
        await append.appendBlock('abc', 3);
        await expect(
          append.appendBlock('d', 1, { conditions: { appendPosition: 0 } })
        ).rejects.toMatchObject({ statusCode: 412 });
        await append.appendBlock('d', 1, { conditions: { appendPosition: 3 } });
        expect((await append.downloadToBuffer()).toString()).toBe('abcd');
        const page = container.getPageBlobClient('page');
        await page.create(2048);
        await page.uploadPages(Buffer.alloc(1024, 42), 512, 1024);
        await page.clearPages(1024, 512);
        const expected = Buffer.alloc(2048);
        expected.fill(42, 512, 1024);
        expect((await page.downloadToBuffer()).equals(expected)).toBe(true);
        const names = [];
        for await (const page of container
          .listBlobsFlat()
          .byPage({ maxPageSize: 1 }))
          names.push(...page.segment.blobItems.map((item) => item.name));
        expect(names).toEqual(['append', 'block', 'page']);
        await container.delete();
      } finally {
        await server.stop();
        await rm(path, { recursive: true });
      }
    }
  );
}

test('lease-protected writes, version selection and tag predicates', async () => {
  const server = await startServer('--versioning');
  try {
    const container = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('history');
    await container.create();
    const blob = container.getBlockBlobClient('file');
    const first = await blob.upload('old', 3);
    expect(first.versionId).toBeTruthy();
    const lease = blob.getBlobLeaseClient();
    await lease.acquireLease(-1);
    await expect(blob.upload('bad', 3)).rejects.toMatchObject({
      statusCode: 412,
    });
    await blob.upload('new', 3, { conditions: { leaseId: lease.leaseId } });
    await lease.releaseLease();
    expect(
      (await blob.withVersion(first.versionId!).downloadToBuffer()).toString()
    ).toBe('old');
    await blob.setTags({ city: 'Tokyo' });
    expect((await blob.getTags()).tags).toEqual({ city: 'Tokyo' });
    await expect(
      blob.download(0, undefined, {
        conditions: { tagConditions: "city = 'Paris'" },
      })
    ).rejects.toMatchObject({ statusCode: 412 });
    const versions = [];
    for await (const item of container.listBlobsFlat({ includeVersions: true }))
      versions.push(item.versionId);
    expect(versions).toHaveLength(2);
    await container.delete();
  } finally {
    await server.stop();
  }
});

test('strict append creation rejects a nonempty body without publishing it', async () => {
  const server = await startServer();
  try {
    const c = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port)
    ).getContainerClient('appendlength');
    await c.create();
    const b = c.getAppendBlobClient('new');
    const url = await b.generateSasUrl({
      permissions: blobSdk.BlobSASPermissions.parse('w'),
      expiresOn: new Date(Date.now() + 60000),
    });
    const r = await fetch(url, {
      method: 'PUT',
      headers: { 'x-ms-blob-type': 'AppendBlob' },
      body: 'x',
    });
    expect([r.status, r.headers.get('x-ms-error-code')]).toEqual([
      400,
      'InvalidOperation',
    ]);
    expect(await b.exists()).toBe(false);
  } finally {
    await server.stop();
  }
});
