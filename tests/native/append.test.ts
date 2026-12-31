// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { testPath, traceChild } from '../paths.ts';
import { expect, test } from 'vitest';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { startServer } from '../server.ts';
import { blobSdk, connectionString } from '../compatibility/adapter/account.ts';

const container = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('inline');
const sample = async (port: number) =>
  (await fetch('http://127.0.0.1:' + port + '/__fasrite/metrics')).json();
const block = Buffer.alloc(1024, 65);

for (const durability of ['strict', 'group'])
  test(
    durability +
      ' journals small appends and folds them without changing pinned data',
    async () => {
      const root = await mkdtemp('build/inline-');
      const start = () =>
        startServer(
          '--location',
          root,
          '--metrics',
          '--durability',
          durability
        );
      let server = await start();
      try {
        const c = container(server.port);
        await c.create();
        const b = c.getAppendBlobClient('tail');
        await b.create();
        await sample(server.port);
        await Promise.all(
          Array.from({ length: 32 }, () => b.appendBlock(block, 1024))
        );
        const stats = await sample(server.port);
        expect(stats.fileWrite.calls).toBe(0);
        expect(stats.dataSync.calls).toBe(0);
        expect(stats.journalSync.calls).toBeGreaterThan(0);
        if (durability === 'strict') expect(stats.journalSync.calls).toBe(32);
        const middle = Buffer.alloc(4096, 66);
        await b.appendBlock(middle, middle.length);
        const snapshot = (await b.createSnapshot()).snapshot!;
        await sample(server.port);
        const replies = await Promise.all(
          Array.from({ length: 40 }, async (_, i) => {
            const data = Buffer.alloc(1024, i);
            const r = await b.appendBlock(data, 1024);
            return { offset: Number(r.blobAppendOffset), data };
          })
        );
        expect((await sample(server.port)).dataSync.calls).toBe(1);
        const prior = Buffer.concat([Buffer.alloc(32768, 65), middle]);
        const expected = Buffer.concat([
          prior,
          ...replies.sort((a, b) => a.offset - b.offset).map((r) => r.data),
        ]);
        expect((await b.downloadToBuffer()).equals(expected)).toBe(true);
        await server.stop();
        server = await start();
        const saved = container(server.port).getAppendBlobClient('tail');
        expect((await saved.downloadToBuffer()).equals(expected)).toBe(true);
        expect(
          (await saved.withSnapshot(snapshot).downloadToBuffer()).equals(prior)
        ).toBe(true);
        expect((await saved.getProperties()).blobCommittedBlockCount).toBe(73);
        await saved.delete({ deleteSnapshots: 'include' });
        await server.stop();
        server = await start();
        expect(
          await container(server.port).getAppendBlobClient('tail').exists()
        ).toBe(false);
      } finally {
        await server.stop();
        await rm(root, { recursive: true, force: true });
      }
    }
  );

for (const point of ['append-written', 'append-synced', 'append-committed'])
  test.skipIf(process.env.FASRITE_WINE === '1')(
    'restart after interruption at ' + point,
    async () => {
      const root = await mkdtemp('build/spill-');
      const args = ['--location', root, '--durability', 'group'];
      const s = await startServer(...args);
      try {
        const c = container(s.port);
        await c.create();
        const b = c.getAppendBlobClient('tail');
        await b.create();
        await Promise.all(
          Array.from({ length: 64 }, () => b.appendBlock(block, block.length))
        );
        await s.stop();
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
        const lines = createInterface({ input: child.stdout });
        try {
          const [line] = await once(lines, 'line');
          const target = container(
            Number(line.split(':').pop())
          ).getAppendBlobClient('tail');
          await expect(
            target.appendBlock(block, block.length)
          ).rejects.toThrow();
          expect((await exited)[0]).toBe(71);
        } finally {
          child.kill();
          await exited;
          lines.close();
        }
        const restored = await startServer(...args);
        try {
          const saved = container(restored.port).getAppendBlobClient('tail');
          const count = point === 'append-committed' ? 65 : 64;
          expect((await saved.getProperties()).blobCommittedBlockCount).toBe(
            count
          );
          expect(
            (await saved.downloadToBuffer()).equals(
              Buffer.alloc(count * 1024, 65)
            )
          ).toBe(true);
          if (count === 64) await saved.appendBlock(block, block.length);
          expect((await stat(root + '/blob/extents/00000001.dat')).size).toBe(
            65 * 1024
          );
        } finally {
          await restored.stop();
        }
      } finally {
        await s.stop();
        await rm(root, { recursive: true, force: true });
      }
    }
  );

for (const point of ['switch', 'snapshot-ready', 'published', 'retired'])
  test.skipIf(process.env.FASRITE_WINE === '1')(
    'inline append and deletion survive a checkpoint interruption at ' + point,
    async () => {
      const root = await mkdtemp('build/inline-checkpoint-');
      const args = ['--location', root, '--durability', 'group'];
      try {
        const initial = await startServer(...args);
        try {
          const c = container(initial.port);
          await c.create();
          const removed = c.getAppendBlobClient('removed');
          await removed.create();
          await removed.appendBlock('before', 6);
        } finally {
          await initial.stop();
        }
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
        const lines = createInterface({ input: child.stdout });
        const deadline = setTimeout(() => child.kill(), 10000);
        try {
          const [line] = await once(lines, 'line');
          const c = container(Number(line.split(':').pop()));
          await c.getAppendBlobClient('removed').delete();
          const b = c.getAppendBlobClient('kept');
          await b.create();
          try {
            await b.appendBlock('after', 5);
          } catch (error) {
            if (!(error instanceof Error)) throw error;
          }
          expect((await exited)[0]).toBe(71);
        } finally {
          clearTimeout(deadline);
          child.kill();
          await exited;
          lines.close();
        }
        const restored = await startServer(...args);
        try {
          const c = container(restored.port);
          expect(await c.getAppendBlobClient('removed').exists()).toBe(false);
          expect(
            (await c.getAppendBlobClient('kept').downloadToBuffer()).toString()
          ).toBe('after');
        } finally {
          await restored.stop();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );
