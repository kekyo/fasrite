import { test, expect } from 'vitest';
import { mkdtemp, rm, mkdir, copyFile } from 'node:fs/promises';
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
      const args = ['--service', 'table', '--location', root];
      const child = spawn('build/fasrite-test', [...args, '--port', '0'], {
        env: { ...process.env, FASRITE_CUT_AT: point },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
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
    const args = ['--service', 'table', '--location', root];
    const child = spawn('build/fasrite-test', [...args, '--port', '0'], {
      env: {
        ...process.env,
        FASRITE_CUT_AT: 'test-threshold',
        FASRITE_TRACE_STREAM: 'slice',
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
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
