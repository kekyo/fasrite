// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { startServer } from '../server.ts';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { statSync } from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { testPath, traceChild } from '../paths.ts';
import { exercise } from '../packages/smoke.ts';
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

test.skipIf(process.env.FASRITE_WINE === '1')(
  'no options and location alone use periodic persistence for all services',
  async () => {
    const root = await mkdtemp('build/default-cli-');
    try {
      for (const args of [
        [],
        ['--location', 'data'],
        ['--location', 'explicit', '--durability', 'periodic'],
      ]) {
        const dir = resolve(root, args[1] ?? '.');
        for (const write of [true, false]) {
          const child = spawn(testPath('fasrite'), args, {
            cwd: root,
            timeout: 20000,
            env: { ...process.env, AZURITE_ACCOUNTS: undefined },
          });
          traceChild(child);
          const done = once(child, 'exit');
          try {
            const ports = [];
            for await (const line of createInterface({ input: child.stdout })) {
              if (line.includes('successfully listening'))
                ports.push(Number(line.split(':').at(-1)));
              if (ports.length === 3) break;
            }
            expect(ports).toEqual([10000, 10001, 10002]);
            await exercise(ports, write);
            for (const service of ['blob', 'queue', 'table'])
              expect(
                statSync(resolve(dir, service, 'metadata.journal'), {
                  throwIfNoEntry: false,
                })?.size ?? 0
              ).toBe(0);
          } finally {
            child.kill();
            expect((await done)[0]).toBe(0);
          }
        }
      }
    } finally {
      await rm(root, { recursive: true });
    }
  },
  30000
);

// Wine's SIGTERM is a forced exit. Wait for a completed default save before
// terminating the process, then verify the actual recovered Table contents.
test.runIf(process.env.FASRITE_WINE === '1')(
  'Wine recovers the completed periodic generation after forced exit',
  async () => {
    const root = await mkdtemp('build/periodic-wine-');
    const start = () =>
      startServer('--service', 'table', '--location', root, '--metrics');
    let s = await start();
    try {
      const table = tableClient(s.port, 'Saved');
      await table.createTable();
      await table.createEntity({ partitionKey: 'p', rowKey: 'r', v: 42 });
      const deadline = performance.now() + 20000;
      for (;;) {
        const stats = await (
          await fetch('http://127.0.0.1:' + s.port + '/__fasrite/metrics')
        ).json();
        expect(stats.journalSync.calls).toBe(0);
        if (!stats.pending) {
          expect(stats.saves.length).toBeGreaterThan(0);
          break;
        }
        expect(performance.now()).toBeLessThan(deadline);
        await delay(250);
      }
      await s.stop();
      s = await start();
      expect((await tableClient(s.port, 'Saved').getEntity('p', 'r')).v).toBe(
        42
      );
    } finally {
      await s.stop();
      await rm(root, { recursive: true });
    }
  },
  30000
);
