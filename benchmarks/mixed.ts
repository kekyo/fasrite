// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { launchServer } from '../tests/server.ts';
import {
  blobSdk,
  connectionString,
  account,
  key,
  queues,
  tableClient,
} from '../tests/compatibility/adapter/account.ts';
import { hashWorkers, sample, ticks } from './suite.ts';
import { distribution, option, report } from './results.ts';

const split = process.env.SPLIT ?? 'none';
const accounts = option('ACCOUNTS', 1, 1, 2);
const cpus = process.env.CPUS
  ? process.env.CPUS.split(',').map((value) =>
      value.trim() ? Number(value) : NaN
    )
  : [];
if (
  !['none', 'service', 'account'].includes(split) ||
  (split === 'account' && accounts !== 2) ||
  cpus.some((n) => !Number.isInteger(n) || n < 0)
)
  throw Error('Invalid topology');
const mode = process.env.MODE ?? 'memory';
const buffers = option('BUFFERS', 2, 1, 8);
const bytes = option('BYTES', 64 << 20, 1, 1 << 30);
const duration = option('DURATION_MS', 2000);
const metrics = process.env.METRICS === '1';
const repeats = option('REPEATS', 1);
const loads = (process.env.LOADS ?? 'idle,put,crc,get').split(',');
if (
  !['memory', 'file'].includes(mode) ||
  ![1, 2, 4, 8].includes(buffers) ||
  loads.some((x) => !['idle', 'put', 'crc', 'get'].includes(x))
)
  throw Error('Invalid mixed workload');
const save = await report('mixed', {
  mode,
  buffers,
  hashWorkers,
  bytes,
  duration,
  metrics,
  repeats,
  loads,
  split,
  accounts,
  cpus,
});
const root = await mkdtemp('build/mixed-');
const children: { pid: number; ports: number[]; stop: () => Promise<void> }[] =
  [];
const launch = async (service: string, count: number, owners?: string) => {
  const child = launchServer(
    [
      '--service',
      service,
      '--port',
      '0',
      '--buffers',
      String(buffers),
      ...(hashWorkers && (service === 'all' || service === 'blob')
        ? ['--hash-workers', hashWorkers]
        : []),
      ...(mode === 'file' ? ['--location', root] : []),
      ...(metrics ? ['--metrics'] : []),
    ],
    owners
  );
  const exit = once(child, 'exit');
  const ports: number[] = [];
  children.push({
    pid: child.pid!,
    ports,
    stop: async () => {
      child.kill();
      await exit;
    },
  });
  for await (const line of createInterface({ input: child.stdout })) {
    if (!line.startsWith('Listening on 127.0.0.1:')) continue;
    ports.push(Number(line.split(':').at(-1)));
    if (ports.length === count) {
      if (cpus.length)
        execFileSync('taskset', [
          '-apc',
          split === 'none'
            ? cpus.join(',')
            : String(cpus[(children.length - 1) % cpus.length]),
          String(child.pid),
        ]);
      return ports;
    }
  }
  throw Error('Listener failed');
};

let stopClient: (() => Promise<void>) | undefined;
type Work = { name: string; bytes: number; run: () => Promise<void> };
try {
  const second = 'other:' + key;
  const owners =
    accounts === 2 && split !== 'account'
      ? account + ':' + key + ';' + second
      : undefined;
  const [blobPort, queuePort, tablePort] =
    split === 'service'
      ? [
          ...(await launch('blob', 1, owners)),
          ...(await launch('queue', 1)),
          ...(await launch('table', 1)),
        ]
      : await launch('all', 3, owners);
  const largePort =
    split === 'account' ? (await launch('blob', 1, second))[0] : blobPort;
  const container = blobSdk.BlobServiceClient.fromConnectionString(
    connectionString(blobPort),
    { retryOptions: { maxTries: 1 } }
  ).getContainerClient('mixed');
  const q = queues(queuePort).getQueueClient('mixed');
  const table = tableClient(tablePort, 'Mixed');
  await Promise.all([container.create(), q.create(), table.createTable()]);
  const small = container.getBlockBlobClient('small');
  const big =
    accounts === 1
      ? container
      : new blobSdk.BlobServiceClient(
          'http://127.0.0.1:' + largePort + '/other',
          new blobSdk.StorageSharedKeyCredential('other', key),
          { retryOptions: { maxTries: 1 } }
        ).getContainerClient('mixed');
  if (big !== container) await big.create();
  const large = big.getBlockBlobClient('large');
  const body = Buffer.alloc(bytes, 97);
  const message = 'a'.repeat(1024);
  await Promise.all([
    table.createEntity({ partitionKey: 'p', rowKey: 'r', Value: 7 }),
    small.upload(message, 1024),
    large.upload(body, bytes),
  ]);
  const url = await large.generateSasUrl({
    permissions: blobSdk.BlobSASPermissions.parse('rw'),
    expiresOn: new Date(Date.now() + 3600000),
  });
  const { getCRC64FromStream } = createRequire(import.meta.url)(
    '../deps/azurite/dist/src/common/utils/utils.js'
  );
  const crc = Buffer.from(
    await getCRC64FromStream(Readable.from([body]))
  ).toString('base64');
  // Body preparation and stream consumption must not block the small clients.
  const client = spawn(process.execPath, ['benchmarks/mixed-load.ts'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exit = once(client, 'exit');
  stopClient = async () => {
    client.kill();
    await exit;
  };
  const replies = createInterface({ input: client.stdout })[
    Symbol.asyncIterator
  ]();
  client.stdin.write(JSON.stringify({ url, crc, bytes }) + '\n');
  if ((await replies.next()).value !== 'ready')
    throw Error('Large client failed to start');
  const foreground: Work[] = [
    {
      name: 'Blob GET',
      bytes: 1024,
      run: async () => {
        if ((await small.downloadToBuffer()).toString() !== message)
          throw Error('Small Blob mismatch');
      },
    },
    {
      name: 'Queue send/receive/delete',
      bytes: 1024,
      run: async () => {
        await q.sendMessage(message);
        const [item] = (await q.receiveMessages()).receivedMessageItems;
        if (item?.messageText !== message)
          throw Error('Queue message mismatch');
        await q.deleteMessage(item.messageId, item.popReceipt);
      },
    },
    {
      name: 'Table GET',
      bytes: 0,
      run: async () => {
        if ((await table.getEntity('p', 'r')).Value !== 7)
          throw Error('Table mismatch');
      },
    },
  ];
  const counters = async () =>
    metrics
      ? await Promise.all(
          children.map(
            async (c) =>
              await (
                await fetch(
                  'http://127.0.0.1:' + c.ports[0] + '/__fasrite/metrics'
                )
              ).json()
          )
        )
      : [];
  const stats = () => Promise.all(children.map((c) => sample(c.pid)));
  for (let repeat = 0; repeat < repeats; repeat++)
    for (const load of loads) {
      const tasks = [...foreground];
      if (load !== 'idle')
        tasks.push({
          name: 'Large ' + load,
          bytes,
          run: async () => {
            client.stdin.write(load + '\n');
            if ((await replies.next()).value !== 'ok')
              throw Error('Large transfer failed');
          },
        });
      for (let i = 0; i < 3; i++) await Promise.all(tasks.map((t) => t.run()));
      await counters();
      const before = await stats();
      const begin = performance.now();
      const samples = await Promise.all(
        tasks.map(async (task) => {
          const latencies: number[] = [];
          do {
            const t = performance.now();
            await task.run();
            latencies.push(performance.now() - t);
          } while (performance.now() - begin < duration);
          return {
            task,
            latencies,
            seconds: (performance.now() - begin) / 1000,
          };
        })
      );
      const after = await stats();
      const timing = await counters();
      const wall = (performance.now() - begin) / 1000;
      const cpuByCore: Record<string, number> = {};
      for (const [i, s] of after.entries()) {
        const core = cpus.length ? String(cpus[i % cpus.length]) : 'unbound';
        cpuByCore[core] =
          (cpuByCore[core] ?? 0) +
          ((s.cpu - before[i].cpu) * 100) / (wall * ticks);
      }
      const serverCpuSeconds = after.reduce(
        (sum, s, i) => sum + (s.cpu - before[i].cpu) / ticks,
        0
      );
      const peakKiB = after.reduce((sum, s) => sum + s.peakKiB, 0);
      for (const { task, latencies, seconds } of samples) {
        await save(
          {
            mode,
            buffers,
            repeat,
            split,
            accounts,
            cpus: cpus.join(','),
            load,
            op: task.name,
            ...distribution(latencies, seconds, task.bytes),
            errors: 0,
            serverCpuSeconds,
            peakKiB,
          },
          { latencies, timing, cpuByCore, processes: after }
        );
      }
    }
} finally {
  await stopClient?.();
  await Promise.all(children.map((c) => c.stop()));
  await rm(root, { recursive: true, force: true });
}
