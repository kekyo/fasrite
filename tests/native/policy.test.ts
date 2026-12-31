// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { startServer } from '../server.ts';
import { tableClient } from '../compatibility/adapter/account.ts';

for (const journal of ['group', 'strict'])
  test.skipIf(process.env.FASRITE_WINE === '1')(
    'switches between ' +
      journal +
      ' journals and periodic deltas without losing updates',
    async () => {
      const root = await mkdtemp('build/policy-');
      const item = (i: number, v: number) => ({
        partitionKey: 'p',
        rowKey: String(i),
        v,
      });
      try {
        let previous = '';
        for (const [i, policy] of [
          journal,
          'periodic',
          'periodic',
          journal,
          'periodic',
        ].entries()) {
          const server = await startServer(
            '--service',
            'table',
            '--durability',
            policy,
            '--location',
            root,
            '--metrics'
          );
          try {
            const table = tableClient(server.port, 'Changes');
            if (i === 0) {
              await table.createTable();
              await table.submitTransaction(
                Array.from({ length: 60 }, (_, id) => ['create', item(id, 0)])
              );
            } else {
              expect(await table.getEntity('p', '0')).toMatchObject({
                v: i - 1,
                etag: previous,
              });
              expect((await table.getEntity('p', '59')).v).toBe(0);
            }
            await table.updateEntity(item(0, i), 'Replace');
            previous = (await table.getEntity('p', '0')).etag;
            const stats = await (
              await fetch(
                'http://127.0.0.1:' + server.port + '/__fasrite/metrics'
              )
            ).json();
            expect(stats.journalSync.calls === 0).toBe(policy === 'periodic');
          } finally {
            await server.stop();
          }
          if (policy === 'periodic')
            expect((await stat(root + '/table/metadata.head')).size).toBe(32);
          else
            expect(
              (await stat(root + '/table/metadata.journal')).size
            ).toBeGreaterThan(0);
        }
      } finally {
        await rm(root, { recursive: true });
      }
    }
  );

test('periodic does not persist memory stores', async () => {
  for (const write of [true, false]) {
    const server = await startServer(
      '--service',
      'table',
      '--durability',
      'periodic',
      '--inMemoryPersistence',
      '--metrics'
    );
    try {
      const table = tableClient(server.port, 'Volatile');
      if (write) {
        await table.createTable();
        await table.createEntity({ partitionKey: 'p', rowKey: '0', value: 1 });
      } else
        await expect(table.getEntity('p', '0')).rejects.toMatchObject({
          statusCode: 404,
        });
      const stats = await (
        await fetch('http://127.0.0.1:' + server.port + '/__fasrite/metrics')
      ).json();
      expect(stats.pending).toBe(0);
      expect(stats.checkpointStart.calls).toBe(0);
    } finally {
      await server.stop();
    }
  }
});
