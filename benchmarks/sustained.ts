// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  blobSdk,
  connectionString,
  queues,
  tableClient,
} from '../tests/compatibility/adapter/account.ts';
import { startServer } from '../tests/server.ts';
import { clients, sample } from './suite.ts';

// The same client can verify a pre-periodic server. Only newer builds
// provide exact wall clock timestamps for distinguishing overlapping requests.
const load = process.env.LOAD ?? 'hot';
const seconds = Number(process.env.DURATION ?? 60);
const metrics = process.env.METRICS === '1';
const policy = process.env.DURABILITY;
assert(['hot', 'grow', 'queue', 'blob'].includes(load));
assert(Number.isFinite(seconds) && seconds > 0);
assert(Number.isSafeInteger(clients) && clients > 0);
const service = load === 'hot' || load === 'grow' ? 'table' : load;
const root = await mkdtemp('build/sustained-');
const start = () =>
  startServer(
    '--service',
    service,
    '--location',
    root,
    ...(policy ? ['--durability', policy] : []),
    ...(metrics ? ['--metrics'] : [])
  );
const now = () =>
  Math.round((performance.timeOrigin + performance.now()) * 1000);
type Save = {
  startUs: number;
  endUs: number;
  dirtyUs: number;
  keys: number;
  bytes: number;
  delta: boolean;
};
type Timing = { start: number; end: number };
const timings: Record<string, Timing[]> = {};
const time = async <T>(name: string, work: () => Promise<T>) => {
  const start = now();
  const result = await work();
  (timings[name] ??= []).push({ start, end: now() });
  return result;
};
const summarize = (events: Timing[], saves: Save[], seconds: number) => {
  const values: number[] = [],
    inside: number[] = [],
    outside: number[] = [];
  for (const e of events) {
    const ms = (e.end - e.start) / 1000;
    values.push(ms);
    if (!saves.length) continue;
    if (saves.some((s) => s.startUs <= e.end && e.start <= s.endUs))
      inside.push(ms);
    else outside.push(ms);
  }
  const percentile = (list: number[], p: number) =>
    list[Math.ceil(list.length * p) - 1] ?? null;
  for (const list of [values, inside, outside]) list.sort((a, b) => a - b);
  return {
    count: events.length,
    rps: events.length / seconds,
    p50ms: percentile(values, 0.5),
    p95ms: percentile(values, 0.95),
    p99ms: percentile(values, 0.99),
    overlaps: inside.length,
    inside99ms: percentile(inside, 0.99),
    outside99ms: percentile(outside, 0.99),
  };
};
const written = async (pid: number) =>
  Number(
    /^write_bytes:\s+(\d+)/m.exec(
      await readFile('/proc/' + pid + '/io', 'utf8')
    )?.[1]
  );
const tableAt = (port: number) => tableClient(port, 'Sustained');
const containerAt = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('sustained');
const queueAt = (port: number, id: number) =>
  queues(port).getQueueClient('sustained' + id);
const key = (n: number) => String(n).padStart(10, '0');
const ids = Array.from({ length: clients }, (_, i) => i);
const count = ids.map(() => 0);
const payloads = ids.map((i) =>
  Buffer.alloc(load === 'blob' && i % 2 ? 1048576 : 1024, i)
);
const setup = async (port: number) => {
  if (load === 'queue')
    await Promise.all(ids.map((id) => queueAt(port, id).create()));
  else if (load === 'blob') await containerAt(port).create();
  else {
    const t = tableAt(port);
    await t.createTable();
    // A stable base allows the hot workload to exercise delta publication.
    for (let n = 0; n < 1000; n += 100)
      await t.submitTransaction(
        Array.from({ length: 100 }, (_, i) => [
          'create',
          { partitionKey: 'base', rowKey: key(n + i), v: n + i },
        ])
      );
  }
};
const client = (port: number, id: number) => {
  const partitionKey = 'p' + id;
  if (load === 'queue') {
    const q = queueAt(port, id);
    return async (n: number) => {
      const body = key(n).padEnd(1024, 'a');
      const sent = await time('send', () => q.sendMessage(body));
      const [m] = (await time('receive', () => q.receiveMessages()))
        .receivedMessageItems;
      assert.equal(m.messageId, sent.messageId);
      assert.equal(m.messageText, body);
      await time('delete', () => q.deleteMessage(m.messageId, m.popReceipt));
    };
  }
  if (load === 'blob') {
    const b = containerAt(port).getBlockBlobClient(partitionKey);
    const body = payloads[id];
    return async (n: number) => {
      body.writeUInt32LE(n);
      await time(id % 2 ? 'large' : 'small', () => b.upload(body, body.length));
    };
  }
  const t = tableAt(port);
  return async (n: number) => {
    const first = load === 'grow' ? (n - 1) * 10 : 0;
    const rows = Array.from({ length: 10 }, (_, i) => ({
      partitionKey,
      rowKey: key(first + i),
      v: n,
    }));
    const result = await t.submitTransaction(
      rows.map((r) => ['upsert', r, 'Replace'])
    );
    assert.equal(result.subResponses.length, 10);
  };
};
const verify = async (port: number) => {
  if (load === 'queue') {
    for (const id of ids) {
      const q = queueAt(port, id);
      assert.equal((await q.getProperties()).approximateMessagesCount, 0);
      assert.equal((await q.peekMessages()).peekedMessageItems.length, 0);
    }
    return 0;
  }
  if (load === 'blob') {
    for (const id of ids) {
      const data = await containerAt(port)
        .getBlockBlobClient('p' + id)
        .downloadToBuffer();
      assert(data.equals(payloads[id]));
    }
    return clients;
  }
  const seen = ids.map(() => 0);
  let base = 0;
  for await (const row of tableAt(port).listEntities()) {
    if (row.partitionKey === 'base') {
      assert.equal(row.rowKey, key(base));
      assert.equal(row.v, base++);
    } else {
      assert(row.partitionKey && row.partitionKey.startsWith('p'));
      const id = Number(row.partitionKey.slice(1));
      const pos = seen[id]++;
      assert.equal(row.rowKey, key(pos));
      assert.equal(
        row.v,
        load === 'grow' ? Math.floor(pos / 10) + 1 : count[id]
      );
    }
  }
  assert.equal(base, 1000);
  for (const id of ids)
    assert.equal(seen[id], load === 'grow' ? count[id] * 10 : 10);
  return seen.reduce((a, b) => a + b, base);
};
let server;
try {
  const startup = now();
  server = await start();
  const { pid, port } = server;
  const counters = async () => {
    const response = await fetch(
      'http://127.0.0.1:' + port + '/__fasrite/metrics'
    );
    assert(response.ok);
    return await response.json();
  };
  await setup(port);
  const streams = ids.map((id) => client(port, id));
  if (metrics) await counters();
  const initial = await written(pid);
  const begin = now();
  const results = await Promise.allSettled(
    ids.map(async (id) => {
      while (now() < begin + seconds * 1e6) {
        await time('cycle', () => streams[id](count[id] + 1));
        count[id]++;
      }
    })
  );
  const end = now();
  for (const result of results)
    if (result.status === 'rejected') throw result.reason;
  assert(count.every((n) => n > 0));
  const peak = (await sample(pid)).peakKiB;
  const writes = (await written(pid)) - initial;
  const stats = metrics ? await counters() : undefined;
  const saves: Save[] = stats?.saves ?? [];
  if (stats?.saves) {
    assert.equal(stats.saveFailures.calls, 0);
    // Finish observing a checkpoint that was still active at the deadline.
    while (saves.length < stats.checkpointStart.calls) {
      assert(now() - end < 120e6, 'Incomplete checkpoint trace');
      await delay(50);
      const more = await counters();
      assert.equal(more.saveFailures.calls, 0);
      saves.push(...more.saves);
    }
  }
  const stopping = now();
  await server.stop();
  const stopped = now();
  const extent =
    service === 'table'
      ? 0
      : (await stat(root + '/' + service + '/extents/00000001.dat')).size;
  const restarting = now();
  server = await start();
  if (load === 'queue') await queueAt(server.port, 0).getProperties();
  else if (load === 'blob')
    await containerAt(server.port).getBlockBlobClient('p0').getProperties();
  else await tableAt(server.port).getEntity('p0', key(0));
  const recovered = now();
  const records = await verify(server.port);
  const rev = (ref: string) =>
    execFileSync('git', ['rev-parse', ref], { encoding: 'utf8' }).trim();
  console.log(
    JSON.stringify({
      load,
      policy: policy ?? 'default',
      metrics,
      clients,
      seconds,
      rev: rev(process.env.FASRITE_REVISION ?? 'HEAD'),
      clientRev: rev('HEAD'),
      count,
      errors: 0,
      records,
      elapsedMs: (end - begin) / 1000,
      setupMs: (begin - startup) / 1000,
      stopMs: (stopped - stopping) / 1000,
      restartMs: (recovered - restarting) / 1000,
      verifyMs: (now() - recovered) / 1000,
      peakKiB: peak,
      writeBytes: writes,
      extentBytes: extent,
      checkpoints: stats?.checkpoint.calls,
      pending: stats?.pending,
      checkpoint: stats?.checkpoint,
      delta: stats?.checkpointDelta,
      dataSync: stats?.dataSync,
      journalSync: stats?.journalSync,
      reused: stats?.reused,
      retained: stats?.retained,
      begin,
      end,
      saves,
      operations: Object.fromEntries(
        Object.entries(timings).map(([name, t]) => [
          name,
          summarize(t, saves, (end - begin) / 1e6),
        ])
      ),
    })
  );
} finally {
  if (server) await server.stop();
  await rm(root, { recursive: true, force: true });
}
