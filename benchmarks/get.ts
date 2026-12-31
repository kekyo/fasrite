// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startReference } from '../tests/differential/reference.ts';
import { testPath } from '../tests/paths.ts';
import { startServer } from '../tests/server.ts';
import {
  blobSdk,
  connectionString,
} from '../tests/compatibility/adapter/account.ts';
import { sample, ticks } from './suite.ts';
import { distribution, option, report } from './results.ts';

const bytes = option('BYTES', 64 << 20, 1, 1 << 30);
const contents = Buffer.alloc(bytes, 97);
const clients = option('CLIENTS', 1, 1, 512);
const requests = option('REQUESTS', Math.max(8, clients), clients);
const delayMs = option('DELAY_MS', 0, 0, 1000);
const mode = process.env.MODE ?? 'memory';
const target = process.env.TARGET ?? 'both';
const metrics = process.env.METRICS === '1';
const buffers = option('BUFFERS', 4, 1, 8);
const repeats = option('REPEATS', 1);
const layout = process.env.LAYOUT ?? 'single';
const partBytes = option('PART_BYTES', 65536, 1025, 4 << 20);
if (
  !['memory', 'file'].includes(mode) ||
  !['both', 'fasrite', 'Azurite'].includes(target) ||
  ![1, 2, 4, 8].includes(buffers) ||
  !['single', 'adjacent', 'separate'].includes(layout) ||
  (layout !== 'single' && (bytes % partBytes || bytes / partBytes > 50000))
)
  throw Error('Invalid GET scenario');
const save = await report('get', {
  mode,
  target,
  clients,
  requests,
  bytes,
  metrics,
  buffers,
  repeats,
  delayMs,
  layout,
  partBytes,
  warmup: 3,
  auth: 'SAS',
});
type Run = {
  seconds: number;
  clientCpuSeconds: number;
  latencies: number[];
  firstBodyMs: number[];
  receives: number;
  sends: number;
};
type Ready = () => Promise<void>;

const native = async (url: URL, ready: Ready): Promise<Run> => {
  const child = spawn(
    testPath('get'),
    [url.port, bytes, clients, requests, delayMs].map(String),
    { stdio: ['pipe', 'pipe', 'inherit'], timeout: 300000 }
  );
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  try {
    child.stdin.write(url.pathname + url.search + '\n');
    if ((await lines.next()).value !== 'ready')
      throw Error('C++ warmup failed');
    await ready();
    child.stdin.end('start\n');
    const line = (await lines.next()).value;
    if ((await exit)[0] !== 0 || !line) throw Error('C++ measurement failed');
    return JSON.parse(line);
  } finally {
    child.kill();
    await exit;
  }
};

const sdk = async (url: URL, ready: Ready): Promise<Run> => {
  const connections = Array.from(
    { length: clients },
    () =>
      new blobSdk.BlobClient(url.href, undefined, {
        retryOptions: { maxTries: 1 },
      })
  );
  let receives = 0;
  const firstBodyMs: number[] = [];
  const download = async (
    client: InstanceType<typeof blobSdk.BlobClient>,
    warmup: boolean,
    started = 0
  ) => {
    const response = await client.download(0, undefined, {
      maxRetryRequests: 0,
    });
    if (response._response.status !== 200 || response.contentLength !== bytes)
      throw Error('Unexpected GET response');
    let size = 0,
      first = 0;
    for await (const chunk of response.readableStreamBody!) {
      if (!warmup && !size && chunk.length) first = performance.now() - started;
      receives++;
      if (
        warmup &&
        !(chunk as Buffer).equals(contents.subarray(size, size + chunk.length))
      )
        throw Error('Unexpected SDK contents');
      const next = size + chunk.length;
      if (
        delayMs &&
        !warmup &&
        Math.floor(next / 1048576) !== Math.floor(size / 1048576)
      )
        await delay(delayMs);
      size = next;
    }
    if (size !== bytes) throw Error('Short SDK response');
    return first;
  };
  for (let i = 0; i < 3; i++)
    await Promise.all(connections.map((client) => download(client, true)));
  await ready();
  receives = 0;
  const latencies: number[] = [];
  const cpu = process.cpuUsage();
  const start = performance.now();
  await Promise.all(
    connections.map(async (client, id) => {
      for (let i = id; i < requests; i += clients) {
        const t = performance.now();
        firstBodyMs.push(await download(client, false, t));
        latencies.push(performance.now() - t);
      }
    })
  );
  const seconds = (performance.now() - start) / 1000;
  const used = process.cpuUsage(cpu);
  return {
    latencies,
    firstBodyMs,
    seconds,
    clientCpuSeconds: (used.user + used.system) / 1e6,
    sends: requests,
    receives,
  };
};

for (const name of target === 'both' ? ['Azurite', 'fasrite'] : [target]) {
  const dir = await mkdtemp(resolve('build', 'get-server-'));
  const file = mode === 'file';
  const enabled = metrics && name === 'fasrite';
  const server =
    name === 'Azurite'
      ? await startReference(dir, file)
      : await startServer(
          '--buffers',
          String(buffers),
          ...(file ? ['--location', dir] : []),
          ...(enabled ? ['--metrics'] : [])
        );
  try {
    const c = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('probe');
    await c.create();
    const blob = c.getBlobClient('data');
    if (layout === 'single') {
      await c.getBlockBlobClient('data').upload(contents, bytes);
    } else {
      const append = c.getAppendBlobClient('data');
      const other = c.getAppendBlobClient('interleaved');
      const gap = Buffer.alloc(4096, 98);
      await append.create();
      if (layout === 'separate') await other.create();
      for (let offset = 0; offset < bytes; offset += partBytes) {
        await append.appendBlock(
          contents.subarray(offset, offset + partBytes),
          partBytes
        );
        if (layout === 'separate') await other.appendBlock(gap, gap.length);
      }
    }
    const url = new URL(
      await blob.generateSasUrl({
        permissions: blobSdk.BlobSASPermissions.parse('r'),
        expiresOn: new Date(Date.now() + 3600000),
      })
    );
    const readMetrics = async () =>
      enabled
        ? await (await fetch(url.origin + '/__fasrite/metrics')).json()
        : undefined;
    for (let repeat = 0; repeat < repeats; repeat++)
      for (const client of repeat % 2 ? ['sdk', 'cpp'] : ['cpp', 'sdk']) {
        let before = 0;
        const result = await (client === 'cpp' ? native : sdk)(
          url,
          async () => {
            await readMetrics();
            before = (await sample(server.pid)).cpu;
          }
        );
        const after = await sample(server.pid);
        const counters = await readMetrics();
        if (
          result.latencies.length !== requests ||
          result.firstBodyMs.length !== requests
        )
          throw Error('Missing GET requests');
        await save(
          {
            name,
            client,
            repeat,
            mode,
            clients,
            delayMs,
            ...distribution(result.latencies, result.seconds, bytes),
            errors: 0,
            clientCpuSeconds: result.clientCpuSeconds,
            serverCpuSeconds: (after.cpu - before) / ticks,
            serverPeakKiB: after.peakKiB,
            clientSends: result.sends,
            clientReceives: result.receives,
            clientUnit:
              client === 'cpp' ? 'io_uring' : 'requests / stream chunks',
            serverSends: counters?.send.calls,
            serverSendMs: counters?.send.ns / 1e6 || undefined,
          },
          {
            latencies: result.latencies,
            firstBodyMs: result.firstBodyMs,
            counters,
          }
        );
      }
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
}
