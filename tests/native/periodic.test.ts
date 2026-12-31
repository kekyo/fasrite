// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import {
  blobSdk,
  connectionString,
  queues,
  tableClient,
} from '../compatibility/adapter/account.ts';
import { testPath, traceChild } from '../paths.ts';
import { startServer } from '../server.ts';
import { checkShutdown } from '../shutdown.ts';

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
      '--durability',
      'periodic',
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

const containerAt = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('periodic');
const queueAt = (port: number) => queues(port).getQueueClient('periodic');

for (const when of ['before', 'during', 'after'])
  local(
    'pins saved and in-flight Blob extents through publication ' + when,
    async () => {
      const root = await mkdtemp('build/periodic-');
      const s = await launch(root, 'blob', { FASRITE_PAUSE_SAVE: 'ready' });
      const bytes = 256 * 1024;
      const size = async () =>
        (await stat(root + '/blob/extents/00000001.dat')).size;
      try {
        const c = containerAt(s.port);
        await c.create();
        const a = c.getBlockBlobClient('first');
        const b = c.getBlockBlobClient('next');
        const write = async (i: number) =>
          b.upload(Buffer.alloc(bytes, i), bytes);
        await a.upload(Buffer.alloc(bytes, 1), bytes);
        expect((await s.stats()).dataSync.calls).toBe(0);
        s.command('s');
        expect(await s.next()).toBe('ready');
        s.command('y');
        expect(await s.next()).toBe('saved');
        expect((await s.stats()).dataSync.calls).toBe(1);
        await a.delete();
        await write(2);
        expect(await size()).toBe(2 * bytes);
        if (when === 'before') await s.crash();
        else {
          s.command('s');
          expect(await s.next()).toBe('ready');
          for (let i = 3; i <= 16; i++) await write(i);
          expect(await size()).toBe(4 * bytes);
          if (when === 'during') {
            s.command('x');
            expect((await s.exited)[0]).toBe(71);
          } else {
            s.command('y');
            expect(await s.next()).toBe('saved');
            await write(17);
            const stats = await s.stats();
            expect(stats.reused.bytes).toBeGreaterThanOrEqual(13 * bytes);
            expect(stats.journalSync.calls).toBe(0);
            await s.crash();
          }
        }
        const r = await startServer('--location', root);
        try {
          const first = containerAt(r.port).getBlockBlobClient('first');
          const next = containerAt(r.port).getBlockBlobClient('next');
          expect(await (when === 'after' ? first : next).exists()).toBe(false);
          const data = await (
            when === 'after' ? next : first
          ).downloadToBuffer();
          expect(
            data.equals(Buffer.alloc(bytes, when === 'after' ? 2 : 1))
          ).toBe(true);
        } finally {
          await r.stop();
        }
      } finally {
        await s.close();
        await rm(root, { recursive: true });
      }
    }
  );

local(
  'periodic Blob saves versions, copies, snapshots and spilled appends',
  async () => {
    const root = await mkdtemp('build/periodic-');
    const s = await launch(root, 'blob', {}, '--versioning');
    try {
      const c = containerAt(s.port);
      await c.create();
      const b = c.getBlockBlobClient('a');
      const data = Buffer.alloc(1025, 34);
      const id = (await b.upload(data, data.length)).versionId!;
      const copy = c.getBlockBlobClient('copy');
      await copy.syncCopyFromURL(b.withVersion(id).url);
      const snap = (await copy.createSnapshot()).snapshot!;
      await b.upload('b', 1);
      const a = c.getAppendBlobClient('append');
      await a.create();
      for (let i = 0; i < 65; i++)
        await a.appendBlock(Buffer.alloc(1024, 42), 1024);
      expect((await s.stats()).dataSync.calls).toBe(0);
      await s.save();
      expect((await s.stats()).dataSync.calls).toBe(1);
      await s.crash();
      const r = await startServer('--location', root, '--versioning');
      try {
        const saved = containerAt(r.port);
        expect(
          (
            await saved
              .getBlockBlobClient('a')
              .withVersion(id)
              .downloadToBuffer()
          ).equals(data)
        ).toBe(true);
        expect(
          (
            await saved
              .getBlockBlobClient('copy')
              .withSnapshot(snap)
              .downloadToBuffer()
          ).equals(data)
        ).toBe(true);
        expect(
          (await saved.getAppendBlobClient('append').downloadToBuffer()).equals(
            Buffer.alloc(65 * 1024, 42)
          )
        ).toBe(true);
      } finally {
        await r.stop();
      }
    } finally {
      await s.close();
      await rm(root, { recursive: true });
    }
  }
);

local(
  'periodic Queue retains saved receipts, bodies and visibility across reuse',
  async () => {
    const root = await mkdtemp('build/periodic-');
    let s = await launch(root, 'queue');
    try {
      const q = queueAt(s.port);
      await q.create();
      await q.sendMessage('a'.repeat(1024));
      const sent = await q.sendMessage('b'.repeat(8192));
      const receipts = (
        await Promise.all(
          Array.from(
            { length: 4 },
            async () =>
              (await q.receiveMessages({ visibilityTimeout: 3600 }))
                .receivedMessageItems
          )
        )
      ).flat();
      expect(receipts).toHaveLength(2);
      const a = receipts.find((r) => r.messageId !== sent.messageId)!;
      const b = receipts.find((r) => r.messageId === sent.messageId)!;
      await q.deleteMessage(a.messageId, a.popReceipt);
      const changed = await q.updateMessage(
        b.messageId,
        b.popReceipt,
        'c'.repeat(8192),
        3600
      );
      await expect(
        q.deleteMessage(b.messageId, b.popReceipt)
      ).rejects.toMatchObject({ statusCode: 400 });
      expect((await s.stats()).dataSync.calls).toBe(0);
      await s.save();
      await q.deleteMessage(b.messageId, changed.popReceipt!);
      for (let i = 0; i < 4; i++) await q.sendMessage('z'.repeat(8192));
      await s.crash();
      s = await launch(root, 'queue');
      const next = queueAt(s.port);
      expect((await next.peekMessages()).peekedMessageItems).toHaveLength(0);
      await next.updateMessage(b.messageId, changed.popReceipt!, undefined, 0);
      const [again] = (await next.receiveMessages()).receivedMessageItems;
      expect(again.messageText).toBe('c'.repeat(8192));
      expect(again.dequeueCount).toBe(2);
      await next.deleteMessage(again.messageId, again.popReceipt);
      await next.sendMessage('expires', { messageTimeToLive: 1 });
      await delay(1100);
      expect((await next.getProperties()).approximateMessagesCount).toBe(0);
      await s.save();
      expect((await s.stats()).dataSync.calls).toBe(0);
      await s.crash();
      const r = await startServer('--service', 'queue', '--location', root);
      try {
        expect(
          (await queueAt(r.port).getProperties()).approximateMessagesCount
        ).toBe(0);
      } finally {
        await r.stop();
      }
    } finally {
      await s.close();
      await rm(root, { recursive: true });
    }
  }
);

local(
  'a failed periodic payload write cannot publish the incomplete Blob',
  async () => {
    const root = await mkdtemp('build/periodic-');
    const s = await launch(root, 'blob', { FASRITE_FAIL_AT: 'write' });
    try {
      const c = containerAt(s.port);
      await c.create();
      const b = c.getBlockBlobClient('a');
      await b.upload('ok', 2);
      await expect(b.upload(Buffer.alloc(1025), 1025)).rejects.toMatchObject({
        statusCode: 500,
      });
      expect((await b.downloadToBuffer()).toString()).toBe('ok');
    } finally {
      await s.close();
      await rm(root, { recursive: true });
    }
  }
);

local(
  'a suspended periodic download retains every byte across overwrites',
  async () => {
    const root = await mkdtemp('build/periodic-');
    const s = await launch(root, 'blob', {
      FASRITE_PERIODIC: 'timer',
      FASRITE_TRACE_STREAM: 'during',
    });
    try {
      const c = containerAt(s.port);
      await c.create();
      const b = c.getBlockBlobClient('reading');
      const data = Buffer.alloc(4 * 1024 * 1024, 17);
      await b.upload(data, data.length);
      const read = b.downloadToBuffer();
      expect(await s.next()).toBe('before');
      expect(await s.next()).toBe('during');
      await b.upload(Buffer.alloc(data.length, 2), data.length);
      await b.upload(Buffer.alloc(data.length, 3), data.length);
      s.command('y');
      expect((await read).equals(data)).toBe(true);
    } finally {
      await s.close();
      await rm(root, { recursive: true });
    }
  }
);

local(
  'repeated checkpoints recycle intermediate payloads at the inline boundary',
  async () => {
    const root = await mkdtemp('build/periodic-');
    const s = await launch(root, 'blob');
    try {
      const c = containerAt(s.port);
      await c.create();
      const b = c.getBlockBlobClient('body');
      const bytes = 1024 * 1024;
      for (let n = 0; n < 8; n++) {
        for (const length of [1023, 1024, 1025, bytes, bytes, bytes])
          await b.upload(Buffer.alloc(length, n), length);
        await s.save();
        const stats = await s.stats();
        expect(stats.dataSync.calls).toBe(1);
        const size = (await stat(root + '/blob/extents/00000001.dat')).size;
        const rss = /VmRSS:\s+(\d+)/.exec(
          await readFile('/proc/' + s.child.pid + '/status', 'utf8')
        )![1];
        console.log(
          'generation',
          n + 1,
          'rssKiB',
          rss,
          'extentBytes',
          size,
          'reusedBytes',
          stats.reused.bytes
        );
        expect(size).toBeLessThanOrEqual(3 * bytes + 1025);
        if (n > 0) expect(stats.reused.bytes).toBeGreaterThanOrEqual(2 * bytes);
      }
    } finally {
      await s.close();
      await rm(root, { recursive: true });
    }
  }
);

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  local(
    'shutdown drains updates during a periodic save on ' + signal,
    async () => {
      const root = await mkdtemp('build/periodic-');
      const s = await launch(root, 'table', { FASRITE_PAUSE_SAVE: 'frozen' });
      try {
        await tableAt(s.port).createTable();
        await update(s.port, 1);
        s.command('s');
        expect(await s.next()).toBe('frozen');
        await update(s.port, 2);
        const expected = await read(s.port);
        s.child.kill(signal);
        s.command('y');
        expect(await s.next()).toBe('saved');
        expect((await s.exited)[0]).toBe(0);
        expect(await recovered(root)).toEqual(expected);
      } finally {
        await s.close();
        await rm(root, { recursive: true });
      }
    }
  );

for (const point of [
  'data-sync',
  'checkpoint-write',
  'checkpoint-sync',
  'head-write',
]) {
  local(
    'retries both generations after a recoverable failure at ' + point,
    async () => {
      const root = await mkdtemp('build/periodic-');
      const s = await launch(root, 'blob', {
        FASRITE_PAUSE_SAVE: 'ready',
        FASRITE_FAIL_AT: point,
        FASRITE_FAIL_ONCE: '1',
        FASRITE_FAIL_AFTER: point === 'head-write' ? undefined : '1',
      });
      try {
        const c = containerAt(s.port);
        await c.create();
        const bytes = 16384;
        const write = async (key: string, n: number) =>
          c.getBlockBlobClient(key).upload(Buffer.alloc(bytes, n), bytes);
        for (let i = 0; i < 10; i++) await write(String(i), 0);
        s.command('s');
        expect(await s.next()).toBe('ready');
        s.command('y');
        expect(await s.next()).toBe('saved');
        await write('0', 1);
        s.command('s');
        if (point === 'head-write') {
          expect(await s.next()).toBe('ready');
          await write('1', 2);
          s.command('y');
        }
        expect(await s.next()).toBe('failed');
        expect(s.errors()).toContain(point);
        expect((await s.stats()).saveFailures.calls).toBe(1);
        await expect(write('2', 3)).rejects.toMatchObject({ statusCode: 503 });
        s.command('s');
        expect(await s.next()).toBe('ready');
        s.command('y');
        expect(await s.next()).toBe('saved');
        expect((await s.stats()).pending).toBe(0);
        await write('3', 4);
        await s.crash();
        const r = await startServer('--location', root);
        try {
          for (const [key, value] of [
            1,
            point === 'head-write' ? 2 : 0,
            0,
            0,
          ].entries()) {
            const data = await containerAt(r.port)
              .getBlockBlobClient(String(key))
              .downloadToBuffer();
            expect(data.equals(Buffer.alloc(bytes, value))).toBe(true);
          }
        } finally {
          await r.stop();
        }
      } finally {
        await s.close();
        await rm(root, { recursive: true });
      }
    }
  );
}

for (const point of ['publish-sync', 'checkpoint-write']) {
  local(
    'reports a failed final save and preserves a complete generation at ' +
      point,
    async () => {
      const root = await mkdtemp('build/periodic-');
      const s = await launch(root, 'table', {
        FASRITE_FAIL_AT: point,
        FASRITE_FAIL_AFTER: '1',
      });
      try {
        await tableAt(s.port).createTable();
        await update(s.port, 1);
        const old = await read(s.port);
        await s.save();
        await update(s.port, 2);
        const latest = await read(s.port);
        s.command('s');
        expect(await s.next()).toBe('failed');
        await expect(update(s.port, 3)).rejects.toThrow();
        s.child.kill();
        expect((await s.exited)[0]).toBe(1);
        expect(s.errors()).toContain(point);
        expect(s.errors()).toContain('final save');
        expect(await recovered(root)).toEqual(
          point === 'publish-sync' ? latest : old
        );
      } finally {
        await s.close();
        await rm(root, { recursive: true });
      }
    }
  );
}

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  for (const service of ['blob', 'all'] as const)
    local(
      'restart multiple accounts after ' + signal + ' with ' + service,
      async () => await checkShutdown(signal, service)
    );
