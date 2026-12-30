import { test, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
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
