// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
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

test('replays append and sparse page patches after an interrupted last frame', async () => {
  const path = await mkdtemp('build/patch-');
  const start = async () =>
    startServer('--location', path, '--metrics', '--durability', 'group');
  let s = await start();
  try {
    const container = () =>
      blobSdk.BlobServiceClient.fromConnectionString(connectionString(s.port), {
        retryOptions: { maxTries: 1 },
      }).getContainerClient('replay');
    await container().create();
    const a = container().getAppendBlobClient('append');
    const p = container().getPageBlobClient('page');
    await a.create();
    await p.create(8192);
    const expected = Buffer.alloc(8192);
    for (let k = 0; k < 8; k++) {
      const part = Buffer.alloc(512, k + 1);
      await a.appendBlock(part, 512, {
        conditions: { appendPosition: 512 * k },
      });
      await p.uploadPages(part, k * 1024, 512);
      part.copy(expected, k * 1024);
    }
    await p.clearPages(2048, 512);
    expected.fill(0, 2048, 2560);
    await p.uploadPages(Buffer.alloc(1024, 34), 3584, 1024);
    expected.fill(34, 3584, 4608);
    const stats = await (
      await fetch('http://127.0.0.1:' + s.port + '/__fasrite/metrics')
    ).json();
    expect(stats.journalDelta.calls).toBeGreaterThanOrEqual(16);
    await s.stop();
    await appendFile(path + '/blob/metadata.journal', Buffer.alloc(7));
    s = await start();
    const recovered = container().getAppendBlobClient('append');
    const data = await recovered.downloadToBuffer();
    for (let k = 0; k < 8; k++)
      expect(
        data.subarray(k * 512, (k + 1) * 512).equals(Buffer.alloc(512, k + 1))
      ).toBe(true);
    await recovered.appendBlock('!', 1, {
      conditions: { appendPosition: 4096 },
    });
    expect(
      (await container().getPageBlobClient('page').downloadToBuffer()).equals(
        expected
      )
    ).toBe(true);
  } finally {
    await s.stop();
    await rm(path, { recursive: true });
  }
});

test('appending the same tail does not copy a growing prefix or change snapshots', async () => {
  const s = await startServer('--metrics');
  try {
    const c = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(s.port),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('tails');
    await c.create();
    const b = c.getAppendBlobClient('growing');
    await b.create();
    const sample = async () =>
      (await fetch('http://127.0.0.1:' + s.port + '/__fasrite/metrics')).json();
    const copies: number[] = [];
    for (let i = 0; i < 1026; ++i) {
      if (i === 65 || i === 1025) {
        const id = (await b.createSnapshot()).snapshot!;
        await sample();
        await b.appendBlock('x', 1, { conditions: { appendPosition: i } });
        copies.push((await sample()).extentCopy.bytes);
        const snapshot = b.withSnapshot(id);
        expect(
          (await snapshot.downloadToBuffer()).equals(Buffer.alloc(i, 120))
        ).toBe(true);
      } else await b.appendBlock('x', 1);
    }
    const replies = await Promise.all(
      ['a', 'b', 'c', 'd'].map((v) => b.appendBlock(v, 1))
    );
    const order = replies
      .map((r, i) => [Number(r.blobAppendOffset), i])
      .sort((a, b) => a[0] - b[0]);
    expect(order.map(([offset]) => offset)).toEqual([1026, 1027, 1028, 1029]);
    expect((await b.downloadToBuffer(1026)).toString()).toBe(
      order.map(([, i]) => 'abcd'[i]).join('')
    );
    expect((await b.getProperties()).blobCommittedBlockCount).toBe(1030);
    await expect(
      b.appendBlock('x', 1, { conditions: { maxSize: 1030 } })
    ).rejects.toMatchObject({ statusCode: 412 });
    await b.seal();
    await expect(b.appendBlock('x', 1)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(copies[1]).toBe(copies[0]);
  } finally {
    await s.stop();
  }
});

test('disabled versioning exposes a single base blob after replacement', async () => {
  const server = await startServer();
  try {
    const container = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('base');
    await container.create();
    const blob = container.getBlockBlobClient('item');
    for (const text of ['old', 'replacement']) {
      const result = await blob.upload(text, text.length);
      expect(result.versionId).toBeUndefined();
    }
    const items = [];
    for await (const item of container.listBlobsFlat({ includeVersions: true }))
      items.push([item.name, item.versionId]);
    expect(items).toEqual([['item', undefined]]);
    expect((await blob.downloadToBuffer()).toString()).toBe('replacement');
  } finally {
    await server.stop();
  }
});
