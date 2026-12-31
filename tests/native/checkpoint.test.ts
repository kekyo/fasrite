// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { testPath, traceChild } from '../paths.ts';
import { test, expect } from 'vitest';
import {
  mkdtemp,
  rm,
  mkdir,
  copyFile,
  rename,
  readdir,
} from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { startServer } from '../server.ts';
import { tableClient } from '../compatibility/adapter/account.ts';

for (const point of ['switch', 'snapshot-ready', 'published', 'retired'])
  test.skipIf(process.env.FASRITE_WINE === '1')(
    'restore at checkpoint phase ' + point,
    async () => {
      const root = await mkdtemp('build/cut-');
      const args = [
        '--service',
        'table',
        '--location',
        root,
        '--durability',
        'group',
      ];
      const child = spawn(
        testPath('fasrite-test'),
        [...args, '--silent', '--port', '0'],
        {
          env: { ...process.env, FASRITE_CUT_AT: point },
          stdio: ['ignore', 'pipe', 'inherit'],
        }
      );
      traceChild(child);
      const exited = once(child, 'exit');
      const deadline = setTimeout(() => child.kill(), 8000);
      const lines = createInterface({ input: child.stdout });
      try {
        const [line] = await once(lines, 'line');
        const table = tableClient(Number(line.split(':').pop()), 'Crash');
        await table.createTable();
        const item = (rowKey: string) => ({ partitionKey: 'p', rowKey });
        await table.createEntity(item('first'));
        // The third update rotates a test journal. A disconnect is allowed only
        // after the complete update has been durably recorded.
        const request = async () => {
          try {
            await table.submitTransaction([
              ['create', item('a')],
              ['create', item('b')],
            ]);
          } catch (error) {
            if (!(error instanceof Error)) throw error;
          }
        };
        const call = request();
        const [code] = await exited;
        await call;
        expect(code).toBe(71);
        const server = await startServer(...args);
        try {
          const names = [];
          for await (const row of tableClient(
            server.port,
            'Crash'
          ).listEntities())
            names.push(row.rowKey);
          expect(names).toEqual(['a', 'b', 'first']);
        } finally {
          await server.stop();
        }
      } finally {
        clearTimeout(deadline);
        child.kill();
        await exited;
        await rm(root, { recursive: true });
      }
    }
  );

test.skipIf(process.env.FASRITE_WINE === '1')(
  'a suspended checkpoint sees exactly its original rows while later commits reach the next journal',
  async () => {
    const root = await mkdtemp('build/view-');
    const args = [
      '--service',
      'table',
      '--location',
      root,
      '--durability',
      'group',
    ];
    const child = spawn(
      testPath('fasrite-test'),
      [...args, '--silent', '--port', '0'],
      {
        env: {
          ...process.env,
          FASRITE_CUT_AT: 'test-threshold',
          FASRITE_TRACE_STREAM: 'slice',
        },
        stdio: ['pipe', 'pipe', 'inherit'],
      }
    );
    traceChild(child);
    const exited = once(child, 'exit');
    const deadline = setTimeout(() => child.kill(), 8000);
    const iterator = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    const next = async () => (await iterator.next()).value;
    const item = (rowKey: string) => ({ partitionKey: 'p', rowKey });
    try {
      const t = tableClient(Number((await next())?.split(':').at(-1)), 'View');
      await t.createTable();
      const rows = Array.from({ length: 96 }, (_, i) => ({
        ...item(String(i).padStart(3, '0')),
        Value: i,
        Text: 'a'.repeat(6000),
      }));
      await t.submitTransaction(rows.map((row) => ['create', row]));
      await t.createEntity({ ...item('end'), Value: 96 });
      expect(await next()).toBe('slice');
      await t.submitTransaction([
        ['update', { ...item('095'), Value: 123 }, 'Replace'],
        ['delete', item('094')],
        ['create', { ...item('new'), Value: 99 }],
      ]);
      await t.updateEntity({ ...item('095'), Value: 321 }, 'Replace');
      child.stdin.write('y');
      expect(await next()).toBe('retired');
      child.kill();
      await exited;
      await mkdir(root + '/frozen/table', { recursive: true });
      await copyFile(
        root + '/table/metadata.snapshot',
        root + '/frozen/table/metadata.snapshot'
      );
      for (const frozen of [true, false]) {
        const restored = await startServer(
          '--service',
          'table',
          '--location',
          root + (frozen ? '/frozen' : '')
        );
        try {
          const table = tableClient(restored.port, 'View');
          const actual = [];
          for await (const row of table.listEntities())
            actual.push([row.rowKey, row.Value]);
          const expected = rows
            .filter((row) => frozen || row.rowKey !== '094')
            .map((row) => [
              row.rowKey,
              !frozen && row.rowKey === '095' ? 321 : row.Value,
            ]);
          expected.push(['end', 96]);
          if (!frozen) expected.push(['new', 99]);
          expect(actual).toEqual(expected);
        } finally {
          await restored.stop();
        }
      }
    } finally {
      clearTimeout(deadline);
      child.kill();
      await exited;
      await rm(root, { recursive: true, force: true });
    }
  },
  20000
);

for (const point of [
  'delta-ready',
  'delta-installed',
  'delta-published',
  'delta-retired',
  'merge-ready',
  'merge-published',
  'merge-retired',
]) {
  test.skipIf(process.env.FASRITE_WINE === '1')(
    'recovers the committed generation after ' + point,
    async () => {
      const root = await mkdtemp('build/generation-');
      const args = [
        '--service',
        'table',
        '--location',
        root,
        '--durability',
        'group',
      ];
      const child = spawn(
        testPath('fasrite-test'),
        [...args, '--silent', '--port', '0'],
        {
          env: { ...process.env, FASRITE_CUT_AT: point },
          stdio: ['ignore', 'pipe', 'inherit'],
        }
      );
      traceChild(child);
      const exited = once(child, 'exit');
      const stop = setTimeout(() => child.kill(), 8000);
      try {
        const [line] = await once(
          createInterface({ input: child.stdout }),
          'line'
        );
        const table = tableClient(Number(line.split(':').pop()), 'Rolling');
        const item = (key: number, Value: number) => ({
          partitionKey: 'p',
          rowKey: String(key),
          Value,
        });
        await table.createTable();
        await table.submitTransaction(
          Array.from({ length: 48 }, (_, i) => ['create', item(i, i)])
        );
        await table.updateEntity(item(0, 0), 'Replace');
        const generations = point.startsWith('merge') ? 4 : 1;
        for (let generation = 1; generation <= generations; generation++) {
          await table.updateEntity(item(0, generation), 'Replace');
          await table.deleteEntity('p', '1');
          try {
            await table.submitTransaction([
              ['create', item(1, generation)],
              ['delete', item(generation + 1, 0)],
            ]);
          } catch (error) {
            if (generation !== generations) throw error;
          }
        }
        expect((await exited)[0]).toBe(71);
        if (point === 'delta-retired') {
          const file = root + '/table/metadata.delta.1';
          await rename(file, file + '.held');
          await expect(startServer(...args)).rejects.toThrow(
            'Server startup failed'
          );
          await rename(file + '.held', file);
        }
        const s = await startServer(...args);
        try {
          expect(
            (await readdir(root + '/table')).filter((name) =>
              name.startsWith('metadata.delta.')
            )
          ).toEqual([]);
          const restored = tableClient(s.port, 'Rolling');
          expect((await restored.getEntity('p', '0')).Value).toBe(generations);
          expect((await restored.getEntity('p', '1')).Value).toBe(generations);
          for (let i = 2; i < generations + 2; i++)
            await expect(
              restored.getEntity('p', String(i))
            ).rejects.toMatchObject({ statusCode: 404 });
          expect((await restored.getEntity('p', '47')).Value).toBe(47);
        } finally {
          await s.stop();
        }
      } finally {
        clearTimeout(stop);
        child.kill();
        await exited;
        await rm(root, { recursive: true, force: true });
      }
    },
    15000
  );
}
