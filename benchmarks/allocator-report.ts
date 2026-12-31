// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { testPath } from '../tests/paths.ts';

type Row = {
  id: string;
  mode: string;
  name: string;
  n: number;
  pair: number;
  index: number;
  phase: string;
  use: boolean;
  errors: number;
  retries: number;
  count: number;
  small?: { count: number; p99ms: number }[];
  [key: string]: unknown;
};
const root = process.env.BENCH_DIR ?? testPath('allocator');
const file = (name: string) => resolve(root, name);
const metrics = [
  'rps',
  'MiBps',
  'cpuNs',
  'p50ms',
  'p95ms',
  'p99ms',
  'connectedKiB',
  'idleKiB',
  'afterKiB',
  'peakKiB',
  'blobP99ms',
  'queueP99ms',
  'tableP99ms',
];
const columns = [
  'phase',
  'pair',
  'index',
  'id',
  'use',
  'count',
  'errors',
  'retries',
  ...metrics,
  'blobCount',
  'queueCount',
  'tableCount',
];
const raw = [columns.join('\t')];
const read = async (phase: string) => {
  const metadata = JSON.parse(await readFile(file(phase + '.json'), 'utf8'));
  const rows: Row[] = (await readFile(file(phase + '.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    assert.equal(row.phase, phase);
    assert.equal(row.errors + row.retries, 0, row.id);
    for (const [i, service] of ['blob', 'queue', 'table'].entries()) {
      if (!row.small) break;
      row[service + 'P99ms'] = row.small[i].p99ms;
      row[service + 'Count'] = row.small[i].count;
    }
    raw.push(columns.map((key) => row[key] ?? '').join('\t'));
    if (!groups.has(row.id)) groups.set(row.id, []);
    const group = groups.get(row.id)!;
    assert.equal(row.pair * 2 + row.index, group.length, row.id);
    assert.equal(row.use, phase !== 'noise' && row.index !== row.pair % 2);
    group.push(row);
  }
  assert(groups.size);
  for (const [id, group] of groups)
    assert.equal(group.length, 2 * metadata.pairs, id);
  return { groups, metadata };
};
const noise = await read('noise');
const sort = (data: number[]) => data.toSorted((a, b) => a - b);
const median = (data: number[]) => {
  const values = sort(data);
  return (
    (values[Math.floor(values.length / 2)] +
      values[Math.floor((values.length - 1) / 2)]) /
    2
  );
};
const range = (data: number[]) => [
  Math.min(...data),
  median(data),
  Math.max(...data),
];
const report = [
  'phase\tid\tmetric\tprimary\tpairs\twins\tnoiseP95\timprovementPct\tAmin\tAmedian\tAmax\tBmin\tBmedian\tBmax\tqualified',
];
const stats = (rows: Row[], metric: string) => {
  const a: number[] = [],
    b: number[] = [],
    delta: number[] = [];
  for (let i = 0; i < rows.length; i += 2) {
    const [first, second] = rows[i].use
      ? [rows[i + 1], rows[i]]
      : [rows[i], rows[i + 1]];
    const x = Number(first[metric]),
      y = Number(second[metric]);
    assert(Number.isFinite(x) && Number.isFinite(y));
    a.push(x);
    b.push(y);
    const higher = metric === 'rps' || metric === 'MiBps';
    const change = x === 0 ? y - x : (y / x - 1) * 100;
    delta.push(higher ? change : -change);
  }
  return { a, b, delta };
};
for (const phase of ['compare', 'repeat']) {
  if (phase === 'repeat' && !existsSync(file(phase + '.jsonl'))) continue;
  const { groups, metadata } = await read(phase);
  for (const key of [
    'revision',
    'serverCpu',
    'cpus',
    'storage',
    'requests',
    'node',
    'compiler',
    'kernel',
    'primary',
  ])
    assert.deepEqual(metadata[key], noise.metadata[key], key);
  for (const [id, rows] of groups) {
    const baseline = noise.groups.get(id);
    assert(baseline, id);
    for (const metric of metrics) {
      if (rows[0][metric] === undefined) continue;
      const diffs = sort(stats(baseline, metric).delta.map(Math.abs));
      const threshold = diffs[Math.ceil(0.95 * diffs.length) - 1];
      const { a, b, delta } = stats(rows, metric);
      const wins = delta.filter((value) => value > 0).length;
      const pct = median(delta);
      const primary =
        metric ===
        metadata.primary[rows[0].mode === 'idle' ? 'idle' : rows[0].name];
      const qualified =
        delta.length >= 10 && wins >= 0.9 * delta.length && pct > threshold;
      report.push(
        [
          phase,
          id,
          metric,
          primary,
          delta.length,
          wins,
          threshold,
          pct,
          ...range(a),
          ...range(b),
          qualified,
        ].join('\t')
      );
      if (primary || qualified)
        console.log(
          phase,
          id,
          metric,
          wins + '/' + delta.length,
          pct.toFixed(2),
          threshold.toFixed(2),
          qualified
        );
    }
  }
}
for (const [name, lines] of [
  ['runs', raw],
  ['summary', report],
] as const)
  await writeFile(file(name + '.tsv'), lines.join('\n') + '\n');
