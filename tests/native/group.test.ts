// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { startServer } from '../server.ts';
import {
  blobSdk,
  connectionString,
  queues,
  tableClient,
} from '../compatibility/adapter/account.ts';

for (const policy of ['strict', 'group']) {
  test(
    policy +
      ' preserves acknowledged concurrent writes and serializes conflicting ETags',
    async () => {
      const root = await mkdtemp('build/commit-');
      const start = async () =>
        startServer(
          '--location',
          root,
          '--metrics',
          ...(policy === 'default' ? [] : ['--durability', policy])
        );
      const container = (port: number) =>
        blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
          retryOptions: { maxTries: 1 },
        }).getContainerClient('concurrent');
      let server = await start();
      try {
        const origin = container(server.port);
        await origin.create();
        const items = Array.from({ length: 96 }, (_, i) => 'id-' + i);
        const counters = async () =>
          (
            await fetch(
              'http://127.0.0.1:' + server.port + '/__fasrite/metrics'
            )
          ).json();
        await counters();
        await Promise.all(
          items.map(
            async (value) =>
              await origin.getBlockBlobClient(value).upload(value, value.length)
          )
        );
        const stats = await counters();
        expect(stats.groups.length).toBe(stats.journalSync.calls);
        let total = 0;
        for (const group of stats.groups) {
          expect(group.waiting).toBeGreaterThanOrEqual(group.updates);
          expect(group.reasons.length).toBeGreaterThan(0);
          expect(group.bytes).toBeGreaterThan(0);
          expect(group.buildNs).toBeGreaterThan(0);
          total += group.updates;
        }
        expect(total).toBe(items.length);
        expect((await counters()).groups).toEqual([]);
        expect(stats.transactions.calls).toBe(items.length);
        expect(stats.commitBuild.calls).toBe(stats.journalSync.calls);
        expect(stats.commitBuild.bytes).toBe(stats.metadataWrite.bytes);
        expect(stats.commitBuild.maxNs).toBeGreaterThan(0);
        if (policy === 'strict')
          expect(stats.journalSync.calls).toBe(items.length);
        else if (process.env.FASRITE_WINE !== '1')
          expect(stats.journalSync.calls).toBeLessThan(items.length);
        const target = origin.getBlockBlobClient('same');
        const { etag } = await target.upload('old', 3);
        const races = await Promise.allSettled(
          items.slice(0, 8).map(
            async (value) =>
              await target.upload(value, value.length, {
                conditions: { ifMatch: etag },
              })
          )
        );
        expect(races.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        for (const r of races)
          if (r.status === 'rejected') expect(r.reason.statusCode).toBe(412);
        await server.stop();
        server = await start();
        const saved = container(server.port);
        for (const value of items)
          expect(
            (
              await saved.getBlockBlobClient(value).downloadToBuffer()
            ).toString()
          ).toBe(value);
        expect(
          (await saved.getBlockBlobClient('same').downloadToBuffer()).toString()
        ).toBe(items[races.findIndex((r) => r.status === 'fulfilled')]);
      } finally {
        await server.stop();
        await rm(root, { recursive: true });
      }
    }
  );
}

for (const policy of ['strict', 'group']) {
  test(
    policy + ' never grants two simultaneous Queue receipts for one message',
    async () => {
      const root = await mkdtemp('build/group-q-');
      const server = await startServer(
        '--service',
        'queue',
        '--durability',
        policy,
        '--location',
        root
      );
      try {
        const q = queues(server.port).getQueueClient('receipt');
        await q.create();
        const first = await q.sendMessage('visible');
        const reads = await Promise.all(
          Array.from({ length: 8 }, async () => await q.receiveMessages())
        );
        expect(reads.flatMap((r) => r.receivedMessageItems)).toHaveLength(1);
        await expect(
          q.deleteMessage(first.messageId, first.popReceipt)
        ).rejects.toMatchObject({ statusCode: 400 });
      } finally {
        await server.stop();
        await rm(root, { recursive: true });
      }
    }
  );

  test(policy + ' keeps competing Table transactions atomic', async () => {
    const root = await mkdtemp('build/group-t-');
    const start = async () =>
      startServer(
        '--service',
        'table',
        '--metrics',
        '--durability',
        policy,
        '--location',
        root
      );
    let server = await start();
    try {
      const table = tableClient(server.port, 'Grouping');
      await table.createTable();
      const item = (rowKey: string) => ({ partitionKey: 'p', rowKey });
      const results = await Promise.allSettled(
        ['x', 'y', 'z'].map(
          async (key) =>
            await table.submitTransaction([
              ['create', item(key)],
              ['create', item('shared')],
            ])
        )
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const counters = await (
        await fetch('http://127.0.0.1:' + server.port + '/__fasrite/metrics')
      ).json();
      expect(counters.tableParse.calls).toBe(3);
      expect(counters.tableRows.calls).toBe(6);
      await server.stop();
      server = await start();
      const keys = [];
      for await (const row of tableClient(
        server.port,
        'Grouping'
      ).listEntities())
        keys.push(row.rowKey);
      expect(keys).toEqual([
        'shared',
        ['x', 'y', 'z'][results.findIndex((r) => r.status === 'fulfilled')],
      ]);
    } finally {
      await server.stop();
      await rm(root, { recursive: true });
    }
  });
}

test('the default file policy groups concurrent durable requests', async () => {
  const root = await mkdtemp('build/default-policy-');
  const server = await startServer(
    '--service',
    'table',
    '--location',
    root,
    '--metrics'
  );
  try {
    const table = tableClient(server.port, 'DefaultPolicy');
    await table.createTable();
    await Promise.all(
      Array.from(
        { length: 32 },
        async (_, i) =>
          await table.createEntity({ partitionKey: 'p', rowKey: String(i) })
      )
    );
    const stats = await (
      await fetch('http://127.0.0.1:' + server.port + '/__fasrite/metrics')
    ).json();
    expect(stats.transactions.calls).toBe(33);
    expect(stats.journalSync.calls).toBeGreaterThan(0);
    if (process.env.FASRITE_WINE !== '1')
      expect(stats.journalSync.calls).toBeLessThan(33);
  } finally {
    await server.stop();
    await rm(root, { recursive: true });
  }
});
