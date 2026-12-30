// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { execFileSync } from 'node:child_process';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { arch, release } from 'node:os';

/** Read a bounded integer option from the environment.
 * @param name Environment variable.
 * @param fallback Default value.
 * @param min Smallest permitted value.
 * @param max Largest permitted value.
 * @returns Validated measurement parameter.
 */
export const option = (
  name: string,
  fallback: number,
  min = 1,
  max = Number.MAX_SAFE_INTEGER
) => {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw Error('Invalid ' + name);
  return n;
};

/** Summarize successful request times separately from the raw samples.
 * @param latencies Per-request durations in milliseconds.
 * @param seconds Measurement interval excluding warmup.
 * @param bytes Bytes per operation.
 * @returns Throughput and nearest-rank percentiles.
 */
export const distribution = (
  latencies: number[],
  seconds: number,
  bytes: number
) => {
  if (!latencies.length || !(seconds > 0)) throw Error('Empty measurement');
  const sorted = [...latencies].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  const rps = latencies.length / seconds;
  return {
    requests: latencies.length,
    bytes,
    rps,
    MiBps: (bytes * rps) / 1048576,
    p50ms: percentile(0.5),
    p95ms: percentile(0.95),
    p99ms: percentile(0.99),
    maxMs: sorted.at(-1),
  };
};

/** Create an isolated benchmark report without recording SAS tokens.
 * @param name Benchmark name.
 * @param settings Effective workload parameters.
 * @returns Append one raw sample and one table row.
 */
export const report = async (
  name: string,
  settings: Record<string, unknown>
) => {
  const path = process.env.BENCH_DIR ?? (await mkdtemp('build/' + name + '-'));
  if (process.env.BENCH_DIR) await mkdir(path, { recursive: true });
  const rev = (cwd: string, revision: string) =>
    execFileSync('git', ['rev-parse', revision], {
      cwd,
      encoding: 'utf8',
    }).trim();
  await writeFile(
    path + '/environment.json',
    JSON.stringify(
      {
        name,
        settings,
        platform: process.platform,
        arch: arch(),
        release: release(),
        node: process.version,
        cpus: /Cpus_allowed_list:\s+([^\n]+)/.exec(
          await readFile('/proc/self/status', 'utf8')
        )?.[1],
        fasrite: rev('.', process.env.FASRITE_REVISION ?? 'HEAD'),
        azurite: rev('deps/azurite', 'HEAD'),
      },
      null,
      2
    ),
    { flag: 'wx' }
  );
  console.log(path);
  let columns: string[] | undefined;
  return async (row: Record<string, unknown>, raw: Record<string, unknown>) => {
    if (!columns) {
      columns = Object.keys(row);
      await writeFile(path + '/comparison.tsv', columns.join('\t') + '\n', {
        flag: 'wx',
      });
    }
    await appendFile(
      path + '/samples.jsonl',
      JSON.stringify({ ...row, ...raw }) + '\n'
    );
    await appendFile(
      path + '/comparison.tsv',
      columns.map((k) => row[k]).join('\t') + '\n'
    );
    console.log(JSON.stringify(row));
  };
};
