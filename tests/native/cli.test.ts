// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test } from 'vitest';
import { checkArguments } from '../cli.ts';

test(
  'help and invalid options exit without creating a workspace',
  checkArguments,
  60000
);

import { expect } from 'vitest';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { launchServer, startServer } from '../server.ts';
import {
  blobSdk,
  queues,
  connectionString,
  tableClient,
} from '../compatibility/adapter/account.ts';

test('shared payload limit charges snapshots once and releases abandoned writes', async () => {
  const proc = launchServer([
    '--service',
    'all',
    '--port',
    '0',
    '--extentMemoryLimit',
    '1',
  ]);
  const ended = once(proc, 'exit');
  try {
    const ports: number[] = [];
    for await (const line of createInterface({ input: proc.stdout })) {
      ports.push(Number(line.split(':').at(-1)));
      if (ports.length === 3) break;
    }
    expect(ports).toHaveLength(3);
    const c = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(ports[0]),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('limits');
    const b = c.getBlockBlobClient('body');
    const q = queues(ports[1]).getQueueClient('messages');
    await c.create();
    await q.create();
    const data = Buffer.alloc(1048575, 42);
    await b.upload(data, data.length);
    await b.createSnapshot();
    await q.sendMessage('A');
    const full = { statusCode: 409, code: 'MemoryExtentStoreAtSizeLimit' };
    await expect(q.sendMessage('B')).rejects.toMatchObject(full);
    await expect(b.upload('new', 3)).rejects.toMatchObject(full);
    expect((await b.downloadToBuffer()).equals(data)).toBe(true);
    const t = tableClient(ports[2], 'Rows');
    await t.createTable();
    await t.createEntity({ partitionKey: 'p', rowKey: 'r', v: 'independent' });
    await b.delete({ deleteSnapshots: 'include' });
    await expect(
      b.upload(Buffer.alloc(1048576), 1048576)
    ).rejects.toMatchObject(full);
    const results = await Promise.allSettled(
      ['a', 'b'].map((name) =>
        c.getBlockBlobClient(name).upload(data, data.length)
      )
    );
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((x) => x.status === 'rejected')?.reason).toMatchObject(
      full
    );
  } finally {
    proc.kill();
    await ended;
  }
}, 30000);

test('zero MB rejects nonempty payloads', async () => {
  const s = await startServer('--extentMemoryLimit=0');
  try {
    const b = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(s.port)
    ).getContainerClient('empty');
    await b.create();
    await b.getBlockBlobClient('zero').upload('', 0);
    await expect(
      b.getBlockBlobClient('full').upload('A', 1)
    ).rejects.toMatchObject({ statusCode: 409 });
  } finally {
    await s.stop();
  }
});

import { mkdtemp, rm } from 'node:fs/promises';
import { testPath } from '../paths.ts';
import { withUnifiedCLI } from '../cli.ts';

for (const memory of [false, true]) {
  test(
    'unified CLI persists only file data across restarts, memory=' + memory,
    async () => {
      for (const reference of process.env.FASRITE_WINE === '1'
        ? [false]
        : [true, false]) {
        const cwd = await mkdtemp(testPath('combined-'));
        const flags = [
          '--disableTelemetry',
          '--blobPort',
          '0',
          '--queuePort',
          '0',
          '--tablePort',
          '0',
          '-s',
          ...(memory
            ? ['--inMemoryPersistence', '--extentMemoryLimit', '64']
            : ['-l', 'data with spaces']),
        ];
        try {
          for (const restart of [false, true]) {
            await withUnifiedCLI(cwd, flags, reference, async ([p, q, t]) => {
              const c = blobSdk.BlobServiceClient.fromConnectionString(
                connectionString(p)
              ).getContainerClient('unified');
              const blob = c.getBlockBlobClient('hello');
              const queue = queues(q).getQueueClient('unified');
              const table = tableClient(t, 'Unified');
              if (restart && memory) {
                expect(await c.exists()).toBe(false);
                expect(await queue.exists()).toBe(false);
                await expect(table.getEntity('p', 'r')).rejects.toMatchObject({
                  statusCode: 404,
                });
                return;
              }
              if (!restart) {
                await c.create();
                await blob.upload('ok', 2);
                await queue.create();
                await queue.sendMessage('ok');
                await table.createTable();
                await table.createEntity({
                  partitionKey: 'p',
                  rowKey: 'r',
                  value: 'ok',
                });
              }
              expect(String(await blob.downloadToBuffer())).toBe('ok');
              expect(
                (await queue.peekMessages()).peekedMessageItems[0].messageText
              ).toBe('ok');
              expect((await table.getEntity('p', 'r')).value).toBe('ok');
            });
          }
        } finally {
          await rm(cwd, { recursive: true, force: true });
        }
      }
    },
    60000
  );
}

import { spawnSync } from 'node:child_process';
test.skipIf(process.env.FASRITE_WINE === '1')(
  'reject the legacy valueless debug flag',
  () => {
    expect(
      spawnSync(testPath('fasrite'), ['--debug', '--version']).status
    ).toBe(1);
  }
);
