// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { release, arch } from 'node:os';

type Measurement = {
  label: string;
  bytes: number;
  count: number;
  errors: number;
  warmupErrors: number;
  concurrency: number;
  rps: number;
  p50ms: number;
  p95ms: number;
  p99ms: number;
  MiBps: number;
};
type Run = Measurement & {
  name: string;
  op: string;
  rev: string;
  policy: string;
  requested: string;
  syncBeforeResponse: boolean;
  stopMs: number;
  serverPeakKiB: number;
  serverCpuSeconds: number;
  recoveryMs: number;
};

const directory = process.env.BENCH_DIR ?? (await mkdtemp('build/compare-'));
await mkdir(directory, { recursive: true });
const cpus = /Cpus_allowed_list:\s+([^\n]+)/.exec(
  await readFile('/proc/self/status', 'utf8')
)?.[1];
const settings = Object.fromEntries(
  [
    'CLIENTS',
    'REQUESTS',
    'SIZES',
    'EXTENDED',
    'LIST_COUNTS',
    'DEPTH',
    'HIDDEN',
    'ROWS',
    'BATCH',
    'MESSAGE_BYTES',
    'FASRITE_WINE',
    'METRICS',
    'BUFFERS',
    'HASH_WORKERS',
    'DURABILITY',
    'CHECKSUMS',
    'WARMUP',
    'TRACE_HTTP',
  ]
    .filter((k) => process.env[k] !== undefined)
    .map((k) => [k, process.env[k]])
);
await writeFile(
  directory + '/environment.json',
  JSON.stringify(
    {
      kernel: release(),
      architecture: arch(),
      cpus,
      settings,
    },
    null,
    2
  )
);
const metrics = [
  'revision',
  'requested',
  'policy',
  'sync_before_response',
  'RPS',
  'MiB/s',
  'p50_ms',
  'p95_ms',
  'p99_ms',
  'CPU_s',
  'peak_KiB',
  'errors',
  'stop_ms',
  'restart_ms',
];
const table = [
  [
    'mode',
    'service',
    'operation',
    'bytes',
    'clients',
    'requests',
    ...['Azurite', 'fasrite'].flatMap((n) => metrics.map((m) => n + '_' + m)),
    'RPS_ratio',
    'p99_reduction_percent',
    'comparable_durability',
  ],
];
const modes = process.env.MODE ? [process.env.MODE] : ['memory', 'file'];
for (const mode of modes) {
  if (mode !== 'memory' && mode !== 'file') throw new Error('Invalid mode');
  for (const service of ['blob', 'queue', 'table']) {
    if (
      process.env.SERVICE &&
      process.env.SERVICE !== 'all' &&
      process.env.SERVICE !== service
    )
      continue;
    const result = spawnSync(
      process.execPath,
      ['benchmarks/' + service + '.ts'],
      {
        encoding: 'utf8',
        maxBuffer: 128 << 20,
        env: { ...process.env, MODE: mode },
        stdio: ['ignore', 'pipe', 'inherit'],
      }
    );
    if (result.error) throw result.error;
    await writeFile(
      directory + '/' + service + '-' + mode + '.jsonl',
      result.stdout
    );
    if (result.status !== 0) process.exitCode = 1;
    const rows: Run[] = result.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const data = rows.filter((r) => r.label && r.count);
    const stats = rows.filter((r) => r.op && r.name);
    const half = data.length / 2;
    if (!half || !Number.isInteger(half) || data.length !== stats.length)
      throw new Error('Incomplete run');
    for (let i = 0; i < half; ++i) {
      const a = data[i],
        b = data[i + half];
      const op = stats[i].op;
      if (
        a.label !== 'Azurite ' + op ||
        b.label !== 'fasrite ' + op ||
        a.bytes !== b.bytes ||
        a.count !== b.count ||
        a.concurrency !== b.concurrency ||
        op !== stats[i + half].op
      )
        throw new Error('Unmatched benchmark operation');
      const fields = (index: number) => {
        const line = data[index],
          info = stats[index];
        const server = rows.find((r) => r.rev && r.name === info.name);
        const restart = rows.find((r) => r.recoveryMs && r.name === info.name);
        return [
          server?.rev,
          server?.requested,
          server?.policy,
          server?.syncBeforeResponse,
          line.rps,
          line.MiBps,
          line.p50ms,
          line.p95ms,
          line.p99ms,
          info.serverCpuSeconds,
          info.serverPeakKiB,
          line.errors + line.warmupErrors,
          restart?.stopMs,
          restart?.recoveryMs,
        ];
      };
      const valid =
        !a.errors && !b.errors && !a.warmupErrors && !b.warmupErrors;
      const ratio = valid ? (b.rps / a.rps).toFixed(3) : '';
      const reduction = valid ? ((1 - b.p99ms / a.p99ms) * 100).toFixed(2) : '';
      table.push(
        [
          mode,
          service,
          op,
          a.bytes,
          a.concurrency,
          a.count,
          ...fields(i),
          ...fields(i + half),
          ratio,
          reduction,
          mode === 'memory',
        ].map((v) => String(v ?? ''))
      );
      console.log(
        mode,
        service,
        op,
        a.bytes,
        Math.round(a.rps),
        Math.round(b.rps),
        valid ? ratio + 'x' : 'errors'
      );
    }
  }
}
if (table.length === 1) throw new Error('Unknown benchmark service');
await writeFile(
  directory + '/comparison.tsv',
  table.map((row) => row.join('\t') + '\n').join('')
);
console.log('Results in', directory);
