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
  let maxBytes = 0;
  const latencies: number[] = [],
    windows: number[] = [],
    events: unknown[] = [];
  for (let i = 0; i < count; ++i) {
    const startTime = performance.now();
    await table.upsertEntity({ ...entity(0), Value: i }, 'Replace');
    latencies.push(performance.now() - startTime);
    const stats = await sample();
    if (stats.checkpoint.calls) {
      windows.push(...latencies.slice(-4));
      events.push({
        i,
        elapsedNs: stats.checkpoint.ns,
        bytes: stats.checkpoint.bytes,
      });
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
      revision: execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).trim(),
      rows,
      count,
      events,
      peakKiB,
      maxBytes,
      recoveryMs,
      p99ms: p99(latencies),
      nearCheckpointP99ms: p99(windows),
      latencies,
    })
  );
} finally {
  await server.stop();
  await rm(root, { recursive: true });
}
