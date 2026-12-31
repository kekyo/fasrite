// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { tableClient } from '../compatibility/adapter/account.ts';
import { testPath, traceChild } from '../paths.ts';
import { startServer } from '../server.ts';

const local = test.skipIf(process.env.FASRITE_WINE === '1');
const launch = async (
  root: string,
  service: string,
  env: NodeJS.ProcessEnv = {},
  ...options: string[]
) => {
  const child = spawn(
    testPath('fasrite-test'),
    [
      '--service',
      service,
      '--port',
      '0',
      '--silent',
      '--metrics',
      '--location',
      root,
      ...options,
    ],
    {
      env: { ...process.env, FASRITE_PERIODIC: 'manual', ...env },
      timeout: 40000,
    }
  );
  traceChild(child);
  let errors = '';
  child.stderr.on('data', (data) => {
    errors += data;
  });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  const next = async () => (await lines.next()).value;
  const port = Number((await next())?.split(':').at(-1));
  const command = (c: string) => child.stdin.write(c);
  const save = async () => {
    command('s');
    expect(await next()).toBe('saved');
  };
  const crash = async () => {
    command('x');
    expect((await exited)[0]).toBe(71);
  };
  const stats = async () =>
    (await fetch('http://127.0.0.1:' + port + '/__fasrite/metrics')).json();
  const close = async () => {
    child.stdin.end();
    child.kill();
    await exited;
  };
  return {
    port,
    command,
    save,
    crash,
    next,
    stats,
    close,
    child,
    exited,
    errors: () => errors,
  };
};
const tableAt = (port: number) => tableClient(port, 'Periodic');
const row = (i: number, Value: number) => ({
  partitionKey: 'p',
  rowKey: String(i).padStart(3, '0'),
  Value,
});
const update = async (port: number, value: number, count = 10) => {
  const items = Array.from({ length: count }, (_, i) => row(i, value));
  const response = await tableAt(port).submitTransaction(
    items.map((item) => ['upsert', item, 'Replace'])
  );
  expect(response.subResponses).toHaveLength(count);
};
const read = async (port: number) => {
  const result = [];
  for await (const r of tableAt(port).listEntities())
    result.push([r.rowKey, r.Value, r.etag]);
  return result;
};
const recovered = async (root: string) => {
  const server = await startServer('--service', 'table', '--location', root);
  try {
    return await read(server.port);
  } finally {
    await server.stop();
  }
};

local(
  'periodic Table coalesces keys, preserves ETags and drops only the unsaved transaction',
  async () => {
    const root = await mkdtemp('build/periodic-');
    const s = await launch(root, 'table');
    try {
      const table = tableAt(s.port);
      await table.createTable();
      await update(s.port, 0, 80);
      const metrics = await s.stats();
      expect(metrics.journalSync.calls).toBe(0);
      expect(metrics.pending).toBe(2);
      expect((await s.stats()).pending).toBe(2);
      await s.save();
      expect((await s.stats()).pending).toBe(0);
      for (let i = 1; i <= 8; i++) await update(s.port, i);
      await table.deleteEntity('p', '000');
      await table.createEntity(row(0, 8));
      await expect(
        table.submitTransaction([
          ['create', row(81, 9)],
          ['create', row(0, 9)],
        ])
      ).rejects.toThrow();
      const saved = await read(s.port);
      expect(saved).toHaveLength(80);
      expect(saved.slice(0, 10).every((r) => r[1] === 8 && r[2])).toBe(true);
      await s.save();
      expect(await s.stats()).toMatchObject({
        checkpointDelta: { calls: 1 },
        pending: 0,
        saves: [{ from: 2, to: 12, keys: 10 }],
      });
      await update(s.port, 9);
      expect((await read(s.port)).slice(0, 10).every((r) => r[1] === 9)).toBe(
        true
      );
      await s.crash();
      expect(await recovered(root)).toEqual(saved);
    } finally {
      await s.close();
      await rm(root, { recursive: true });
    }
  }
);

for (const again of [false, true])
  local(
    'a paused Table save isolates later transactions, follow-up=' + again,
    async () => {
      const root = await mkdtemp('build/periodic-');
      const s = await launch(root, 'table', { FASRITE_PAUSE_SAVE: 'frozen' });
      try {
        const table = tableAt(s.port);
        await table.createTable();
        await update(s.port, 1);
        const first = await read(s.port);
        s.command('s');
        expect(await s.next()).toBe('frozen');
        await update(s.port, 2);
        await table.deleteEntity('p', '004');
        await table.createEntity(row(15, 3));
        const second = await read(s.port);
        s.command('y');
        expect(await s.next()).toBe('saved');
        expect((await s.stats()).pending).toBe(3);
        if (again) {
          s.command('s');
          expect(await s.next()).toBe('frozen');
          s.command('y');
          expect(await s.next()).toBe('saved');
        }
        await s.crash();
        expect(await recovered(root)).toEqual(again ? second : first);
      } finally {
        await s.close();
        await rm(root, { recursive: true });
      }
    }
  );

for (const [at, cycles, visible] of [
  ['snapshot-ready', 0, false],
  ['delta-installed', 1, false],
  ['delta-published', 1, true],
  ['merge-ready', 4, false],
  ['merge-published', 4, true],
] as const)
  local('periodic Table recovers an entire generation at ' + at, async () => {
    const root = await mkdtemp('build/periodic-');
    const s = await launch(root, 'table', { FASRITE_CUT_AT: at });
    try {
      await tableAt(s.port).createTable();
      await update(s.port, 0, 90);
      let expected = await read(s.port);
      for (let i = 1; i <= cycles; i++) {
        await s.save();
        await update(s.port, i);
        if (i < cycles || visible) expected = await read(s.port);
      }
      s.command('s');
      expect((await s.exited)[0]).toBe(71);
      if (cycles) expect(await recovered(root)).toEqual(expected);
      else
        await expect(recovered(root)).rejects.toMatchObject({
          statusCode: 404,
        });
    } finally {
      await s.close();
      await rm(root, { recursive: true });
    }
  });

local(
  'the five-second timer runs during writes and leaves an idle generation alone',
  async () => {
    const root = await mkdtemp('build/periodic-');
    const s = await launch(root, 'table', { FASRITE_PERIODIC: 'timer' });
    try {
      const start = performance.now();
      await tableAt(s.port).createTable();
      let writing = true;
      const changes = async () => {
        try {
          for (let i = 0; writing; i++) {
            await update(s.port, i);
            await delay(120);
          }
        } finally {
          writing = false;
        }
      };
      const writer = changes();
      try {
        expect(await s.next()).toBe('saved');
      } finally {
        writing = false;
        await writer;
      }
      expect(performance.now() - start).toBeGreaterThan(4300);
      await update(s.port, 1000);
      const expected = await read(s.port);
      expect(await s.next()).toBe('saved');
      const file = root + '/table/metadata.snapshot';
      const before = await stat(file);
      expect(await s.next()).toBe('idle');
      expect((await stat(file)).mtimeMs).toBe(before.mtimeMs);
      expect((await s.stats()).saves).toHaveLength(2);
      await s.close();
      expect(await recovered(root)).toEqual(expected);
    } finally {
      await s.close();
      await rm(root, { recursive: true });
    }
  },
  30000
);
