import { expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startServer } from '../server.ts';
import {
  blobSdk,
  connectionString,
  queues,
} from '../compatibility/adapter/account.ts';

const sample = async (port: number) =>
  (await fetch('http://127.0.0.1:' + port + '/__fasrite/metrics')).json();
const container = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('durable');

test('only newly written extents need syncing before a durable snapshot', async () => {
  const root = await mkdtemp('build/durable-');
  const start = async () => startServer('--location', root, '--metrics');
  let server = await start();
  try {
    const c = container(server.port);
    await c.create();
    const blob = c.getBlockBlobClient('foo');
    await blob.upload('first', 5);
    expect(await sample(server.port)).toMatchObject({ dataSync: { calls: 1 } });
    await blob.setMetadata({ color: 'red' });
    const id = (await blob.createSnapshot()).snapshot!;
    expect(await sample(server.port)).toMatchObject({
      dataSync: { calls: 0 },
      journalSync: { calls: 2 },
    });
    await blob.upload('next', 4);
    expect(await sample(server.port)).toMatchObject({ dataSync: { calls: 1 } });
    await server.stop();
    server = await start();
    const saved = container(server.port).getBlockBlobClient('foo');
    expect((await saved.downloadToBuffer()).toString()).toBe('next');
    expect((await saved.withSnapshot(id).downloadToBuffer()).toString()).toBe(
      'first'
    );
    await saved.setMetadata({ color: 'blue' });
    expect(await sample(server.port)).toMatchObject({
      dataSync: { calls: 0 },
      journalSync: { calls: 1 },
    });
  } finally {
    await server.stop();
    await rm(root, { recursive: true });
  }
});

test('durable receipt updates sync the journal once and preserve visibility on restart', async () => {
  const root = await mkdtemp('build/durable-');
  const start = async () =>
    startServer('--service', 'queue', '--location', root, '--metrics');
  let server = await start();
  try {
    const q = queues(server.port).getQueueClient('receipt');
    await q.create();
    await q.sendMessage('one');
    await sample(server.port);
    const [item] = (await q.receiveMessages()).receivedMessageItems;
    expect(await sample(server.port)).toMatchObject({
      dataSync: { calls: 0 },
      journalSync: { calls: 1 },
    });
    await server.stop();
    server = await start();
    const restored = queues(server.port).getQueueClient('receipt');
    expect((await restored.peekMessages()).peekedMessageItems).toHaveLength(0);
    await restored.deleteMessage(item.messageId, item.popReceipt);
  } finally {
    await server.stop();
    await rm(root, { recursive: true });
  }
});

test.skipIf(process.env.FASRITE_WINE === '1')(
  'failed startup preserves the last acknowledged state',
  async () => {
    const root = await mkdtemp('build/start-failure-');
    const start = async () => await startServer('--location', root);
    let server = await start();
    try {
      const c = container(server.port);
      await c.create();
      await c.getBlockBlobClient('saved').upload('prior', 5);
      await server.stop();
      process.env.FASRITE_BINARY = resolve('build/fasrite-test');
      process.env.FASRITE_FAIL_AT = 'startup';
      try {
        await expect(
          start().then(async (child) => {
            await child.stop();
          })
        ).rejects.toThrow('Server startup failed');
      } finally {
        delete process.env.FASRITE_BINARY;
        delete process.env.FASRITE_FAIL_AT;
      }
      server = await start();
      expect(
        (
          await container(server.port)
            .getBlockBlobClient('saved')
            .downloadToBuffer()
        ).toString()
      ).toBe('prior');
    } finally {
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
);

for (const durability of ['strict', 'group'])
  for (const point of ['write', 'data-sync', 'journal-write', 'journal-sync'])
    test.skipIf(process.env.FASRITE_WINE === '1')(
      durability + ' failed ' + point + ' never acknowledges a partial upload',
      async () => {
        const root = await mkdtemp('build/failure-');
        const start = async () =>
          startServer('--location', root, '--durability', durability);
        let server = await start();
        try {
          const c = container(server.port);
          await c.create();
          await c.getBlockBlobClient('object').upload('prior', 5);
          await server.stop();
          process.env.FASRITE_BINARY = resolve('build/fasrite-test');
          process.env.FASRITE_FAIL_AT = point;
          try {
            server = await start();
          } finally {
            delete process.env.FASRITE_FAIL_AT;
            delete process.env.FASRITE_BINARY;
          }
          const blob = container(server.port).getBlockBlobClient('object');
          await expect(blob.upload('changed', 7)).rejects.toMatchObject({
            statusCode: 500,
          });
          expect((await blob.downloadToBuffer()).toString()).toBe('prior');
          await server.stop();
          server = await start();
          const body = await container(server.port)
            .getBlockBlobClient('object')
            .downloadToBuffer();
          // The write may survive a reported sync failure, but it must be whole.
          expect(
            point === 'journal-sync' ? ['prior', 'changed'] : ['prior']
          ).toContain(body.toString());
        } finally {
          await server.stop();
          await rm(root, { recursive: true });
        }
      }
    );
