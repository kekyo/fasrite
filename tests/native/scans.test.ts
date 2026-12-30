// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { startServer } from '../server.ts';
import {
  blobSdk,
  connectionString,
  tableClient,
} from '../compatibility/adapter/account.ts';

test('list pagination seeks past common directories and merges committed and staged keys', async () => {
  const s = await startServer('--metrics');
  try {
    const c = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(s.port)
    ).getContainerClient('pages');
    await c.create();
    const names = ['a', 'b/0', 'b/1', 'b/2', 'c', 'd'];
    for (const name of names) await c.getBlockBlobClient(name).upload('', 0);
    const block = Buffer.from('block').toString('base64');
    for (const name of ['a', 'b', 'z'])
      await c.getBlockBlobClient(name).stageBlock(block, 'x', 1);
    const sample = async () =>
      (await fetch('http://127.0.0.1:' + s.port + '/__fasrite/metrics')).json();
    await sample();
    const pages = c.listBlobsFlat().byPage({ maxPageSize: 2 });
    const first = await pages.next();
    expect(
      first.value.segment.blobItems.map((x: { name: string }) => x.name)
    ).toEqual(names.slice(0, 2));
    expect((await sample()).blobScan.calls).toBe(3);
    const second = await pages.next();
    expect(
      second.value.segment.blobItems.map((x: { name: string }) => x.name)
    ).toEqual(names.slice(2, 4));
    expect((await sample()).blobScan.calls).toBe(3);
    const hierarchy = [];
    for await (const item of c
      .listBlobsByHierarchy('/', { includeUncommitedBlobs: true })
      .byPage({ maxPageSize: 1 })) {
      for (const x of [
        ...item.segment.blobItems,
        ...(item.segment.blobPrefixes ?? []),
      ])
        hierarchy.push(x.name);
    }
    expect(hierarchy).toEqual(['a', 'b', 'b/', 'c', 'd', 'z']);
  } finally {
    await s.stop();
  }
});

test('indexed tag queries track committed replacements, deletions and recovery', async () => {
  const root = await mkdtemp('build/tags-');
  const start = async () =>
    startServer('--location', root, '--metrics', '--durability', 'group');
  let s = await start();
  try {
    const container = () =>
      blobSdk.BlobServiceClient.fromConnectionString(
        connectionString(s.port)
      ).getContainerClient('indexed');
    await container().create();
    const find = async () => {
      const names = [];
      for await (const b of container()
        .findBlobsByTags(`"kind" = 'one'`)
        .byPage({ maxPageSize: 1 }))
        for (const item of b.blobs) names.push(item.name);
      return names;
    };
    for (const name of ['a', 'b', 'c', 'd'])
      await container()
        .getBlockBlobClient(name)
        .upload('x', 1, { tags: { kind: 'one' } });
    await container().getBlockBlobClient('a').setTags({ kind: 'two' });
    await container().getBlockBlobClient('b').upload('y', 1);
    await container().getBlockBlobClient('c').delete();
    expect(await find()).toEqual(['d']);
    expect(
      (
        await (
          await fetch('http://127.0.0.1:' + s.port + '/__fasrite/metrics')
        ).json()
      ).tagScan.calls
    ).toBe(1);
    await s.stop();
    s = await start();
    expect(await find()).toEqual(['d']);
  } finally {
    await s.stop();
    await rm(root, { recursive: true });
  }
});

test('bounded Table ranges agree with a full scan across pages, reversed comparisons and overlapping unions', async () => {
  const s = await startServer('--service', 'table', '--metrics');
  try {
    const t = tableClient(s.port, 'Ranges');
    await t.createTable();
    for (const partitionKey of ['a', 'aa', 'z']) {
      const rows = ['', 'a', 'aa', 'b', 'ba', 'c', '😀', '\ue000'].map(
        (rowKey) => ({ partitionKey, rowKey })
      );
      await t.submitTransaction(rows.map((row) => ['create', row]));
    }
    const query = async (filter: string) => {
      const rows = [];
      for await (const page of t
        .listEntities({ queryOptions: { filter } })
        .byPage({ maxPageSize: 2 }))
        for (const r of page) rows.push(r.partitionKey + '/' + r.rowKey);
      return rows;
    };
    const sample = async () =>
      (await fetch('http://127.0.0.1:' + s.port + '/__fasrite/metrics')).json();
    await sample();
    expect(await query("PartitionKey eq 'a' and RowKey eq 'aa'")).toEqual([
      'a/aa',
    ]);
    expect((await sample()).tableScan.calls).toBe(1);
    for (const expr of [
      "PartitionKey ge 'a' and PartitionKey lt 'z' and RowKey le 'b'",
      "PartitionKey gt 'a' and 'z' ge PartitionKey and RowKey gt '😀'",
      "PartitionKey eq 'aa' and (RowKey ge 'b' or 'ba' gt RowKey)",
      "PartitionKey eq 'z' and RowKey ge 'a' and RowKey lt 'a'",
      "PartitionKey eq 'a' or RowKey eq ''",
      "(PartitionKey eq 'aa' and RowKey eq 'b') or PartitionKey eq 'a'",
    ])
      expect(await query(expr)).toEqual(
        await query('not (not (' + expr + '))')
      );
  } finally {
    await s.stop();
  }
});
