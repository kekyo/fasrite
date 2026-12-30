import { sample as processSample, ticks } from './suite.ts';
import { statSync } from 'node:fs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { startServer } from '../tests/server.ts';
import { tableClient } from '../tests/compatibility/adapter/account.ts';

const rows = Number(process.env.ROWS ?? 1000),
  count = Number(process.env.REQUESTS ?? 1280);
if (![rows, count].every((n) => Number.isSafeInteger(n) && n > 0))
  throw Error('Invalid checkpoint load');
const root = await mkdtemp('build/checkpoint-');
const start = async () =>
  await startServer('--service', 'table', '--location', root, '--metrics');
let server = await start();
try {
  const table = tableClient(server.port, 'Cycle');
  await table.createTable();
  const entity = (i: number) => ({
    partitionKey: 'p',
    rowKey: String(i),
    Value: i,
  });
  for (let i = 0; i < rows; i += 100)
    await table.submitTransaction(
      Array.from({ length: Math.min(100, rows - i) }, (_, j) => [
        'create',
        entity(i + j),
      ])
    );
  const sample = async () =>
    await (
      await fetch('http://127.0.0.1:' + server.port + '/__fasrite/metrics')
    ).json();
  await sample();
  const before = await processSample(server.pid);
  let maxBytes = 0;
  const time: number[] = [];
  const phases: Record<string, number>[] = [];
  const intervals: { first: number; last: number }[] = [];
  let first: number | undefined;
  const latencies: number[] = [],
    windows: number[] = [],
    events: unknown[] = [];
  for (let i = 0; i < count; ++i) {
    const startTime = performance.now();
    await table.upsertEntity({ ...entity(0), Value: i }, 'Replace');
    latencies.push(performance.now() - startTime);
    const stats = await sample();
    time.push(startTime);
    if (stats.checkpointStart?.calls) first = i;
    phases.push(
      Object.fromEntries(
        [
          'checkpointEncode',
          'checkpointCrc',
          'checkpointWrite',
          'checkpointSync',
          'checkpointPublish',
        ].map((k) => [k, stats[k]?.ns ?? 0])
      )
    );
    if (stats.checkpoint.calls) {
      const began = performance.now() - stats.checkpoint.ns / 1e6;
      const start =
        first ??
        Math.max(
          0,
          time.findLastIndex((t) => t <= began)
        );
      intervals.push({ first: start, last: i });
      const totals = Object.fromEntries(
        Object.keys(phases[i]).map((k) => [
          k,
          phases.slice(start, i + 1).reduce((sum, v) => sum + v[k], 0),
        ])
      );
      events.push({
        i,
        elapsedNs: stats.checkpoint.ns,
        bytes: stats.checkpoint.bytes,
        first: start,
        startMs: time[start] - time[0],
        endMs: performance.now() - time[0],
        ...totals,
      });
      first = undefined;
    }
    const sizes = await Promise.all(
      ['metadata.journal', 'metadata.journal.1'].map(
        async (file) =>
          statSync(root + '/table/' + file, { throwIfNoEntry: false })?.size ??
          0
      )
    );
    maxBytes = Math.max(maxBytes, sizes[0] + sizes[1]);
  }
  for (const interval of intervals)
    windows.push(
      ...latencies.slice(Math.max(0, interval.first - 3), interval.last + 4)
    );
  const after = await processSample(server.pid);
  const peakKiB = Number(
    /VmHWM:\s+(\d+)/.exec(
      await readFile('/proc/' + server.pid + '/status', 'utf8')
    )?.[1]
  );
  await server.stop();
  const restart = performance.now();
  server = await start();
  if (
    (await tableClient(server.port, 'Cycle').getEntity('p', '0')).Value !==
    count - 1
  )
    throw Error('Missing acknowledged update');
  const recoveryMs = performance.now() - restart;
  const p99 = (a: number[]) =>
    [...a].sort((a, b) => a - b)[Math.ceil(a.length * 0.99) - 1];
  console.log(
    JSON.stringify({
      revision: execFileSync(
        'git',
        ['rev-parse', process.env.FASRITE_REVISION ?? 'HEAD'],
        {
          encoding: 'utf8',
        }
      ).trim(),
      rows,
      count,
      events,
      peakKiB,
      serverCpuSeconds: (after.cpu - before.cpu) / ticks,
      windowRequests: windows.length,
      maxBytes,
      recoveryMs,
      p99ms: p99(latencies),
      nearCheckpointP99ms: p99(windows),
      latencies,
      starts: time.map((t) => t - time[0]),
    })
  );
} finally {
  await server.stop();
  await rm(root, { recursive: true });
}
