// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startReference } from '../tests/differential/reference.ts';
import { startServer } from '../tests/server.ts';
import { testPath } from '../tests/paths.ts';
import { measure } from './measure.ts';

/** Optional CPU workers for the native Blob server only. */
export const hashWorkers = process.env.HASH_WORKERS;
if (
  hashWorkers !== undefined &&
  !['0', '1', '2', '4', '8'].includes(hashWorkers)
)
  throw new Error('Invalid HASH_WORKERS');
const mode = process.env.MODE ?? 'memory';
if (mode !== 'memory' && mode !== 'file') throw new Error('Invalid MODE');
/** Operating system CPU timer frequency. */
export const ticks = Number(execFileSync('getconf', ['CLK_TCK']));
/** Read process CPU time and peak RSS outside the measured loop.
 * @param pid Local process ID.
 * @returns CPU ticks and peak memory in KiB.
 */
export const sample = async (pid: number) => {
  const fields = (await readFile('/proc/' + pid + '/stat', 'utf8')).split(' ');
  const status = await readFile('/proc/' + pid + '/status', 'utf8');
  return {
    cpu: Number(fields[13]) + Number(fields[14]),
    peakKiB: Number(/VmHWM:\s+(\d+)/.exec(status)?.[1]),
  };
};
type Work = (id: number) => Promise<void>;

// A checkpoint may rename or retire a generation during the scan. Sample
// only existing files. Peak sizes are lower bounds, not a filesystem quota.
const footprint = (directory: string) => {
  let logical = 0,
    allocated = 0;
  for (const name of readdirSync(directory, {
    recursive: true,
    encoding: 'utf8',
  })) {
    const file = statSync(resolve(directory, name), { throwIfNoEntry: false });
    if (!file?.isFile()) continue;
    logical += file.size;
    allocated += file.blocks * 512;
  }
  return { logical, allocated };
};

const written = async (pid: number) => {
  const io = await readFile('/proc/' + pid + '/io', 'utf8');
  return Number(/^write_bytes:\s+(\d+)/m.exec(io)?.[1]);
};
type Benchmark = (op: string, bytes: number, work: Work) => Promise<void>;
type Scenario = (
  port: number,
  bench: Benchmark
) => Promise<(port: number) => Promise<void>>;

// The comparison client can run against a binary from another revision.
const defaultPolicy = () => {
  const wine = process.env.FASRITE_WINE === '1';
  const help = execFileSync(
    wine ? 'wine' : (process.env.FASRITE_BINARY ?? testPath('fasrite')),
    wine ? [resolve('build/windows/fasrite.exe'), '--help'] : ['--help'],
    { encoding: 'utf8' }
  );
  const policy = /--durability .*\((\w+)\)/.exec(help)?.[1];
  if (!policy) throw Error('Cannot identify the server default policy');
  return policy;
};

/** Exercise an identical workload on fresh isolated instances of both servers.
 * @param service Target service.
 * @param scenario Workload returning a read probe for recovery.
 * @param nativeOnly Profile a native storage configuration without the reference server.
 */
export const compare = async (
  service: 'blob' | 'queue' | 'table',
  scenario: Scenario,
  nativeOnly = false
) => {
  const run = async (name: 'Azurite' | 'fasrite') => {
    const path = await mkdtemp(resolve('build', 'bench-'));
    const fileMode = mode === 'file';
    const metrics = name === 'fasrite' && process.env.METRICS === '1';
    const reference = name === 'Azurite';
    const requested =
      fileMode && !reference
        ? (process.env.DURABILITY ?? 'default')
        : undefined;
    const policy = !fileMode
      ? 'memory'
      : reference
        ? 'periodic'
        : requested === 'default'
          ? defaultPolicy()
          : requested;
    const syncBeforeResponse = policy === 'group' || policy === 'strict';
    const start = async () =>
      reference
        ? startReference(path, fileMode, service)
        : startServer(
            ...(service === 'blob' && hashWorkers
              ? ['--hash-workers', hashWorkers]
              : []),
            ...(metrics ? ['--metrics'] : []),
            ...(process.env.BUFFERS ? ['--buffers', process.env.BUFFERS] : []),
            ...(fileMode && process.env.DURABILITY
              ? ['--durability', process.env.DURABILITY]
              : []),
            '--service',
            service,
            ...(fileMode ? ['--location', path] : [])
          );
    const rev = execFileSync(
      'git',
      [
        'rev-parse',
        reference ? 'HEAD' : (process.env.FASRITE_REVISION ?? 'HEAD'),
      ],
      {
        cwd: reference ? 'deps/azurite' : '.',
        encoding: 'utf8',
      }
    ).trim();
    const results: Awaited<ReturnType<typeof measure>>[] = [];
    let server;
    try {
      server = await start();
      const pid = server.pid;
      console.log(
        JSON.stringify({
          name,
          service,
          mode,
          rev,
          clientRev: execFileSync('git', ['rev-parse', 'HEAD'], {
            encoding: 'utf8',
          }).trim(),
          requested,
          policy,
          syncBeforeResponse,
          hashWorkers:
            !reference && service === 'blob' && process.env.FASRITE_WINE !== '1'
              ? (hashWorkers ?? '2')
              : undefined,
          node: process.version,
          platform:
            !reference && process.env.FASRITE_WINE === '1'
              ? 'windows-wine'
              : process.platform,
          sync: fileMode
            ? syncBeforeResponse
              ? policy + ' sync before response'
              : 'periodic metadata autosave'
            : undefined,
        })
      );
      const url = 'http://127.0.0.1:' + server.port + '/__fasrite/metrics';
      const counters = async () => {
        const r = await fetch(url);
        if (!r.ok) throw Error('Metrics unavailable');
        return await r.json();
      };
      const track = fileMode && !reference && process.env.DISK_USAGE === '1';
      const probe = await scenario(server.port, async (op, bytes, work) => {
        let before: Awaited<ReturnType<typeof sample>> | undefined;
        let baseline = 0;
        let timer: NodeJS.Timeout | undefined;
        let initial: ReturnType<typeof footprint> | undefined;
        const peak = { logical: 0, allocated: 0 };
        const observe = () => {
          const current = footprint(path);
          peak.logical = Math.max(peak.logical, current.logical);
          peak.allocated = Math.max(peak.allocated, current.allocated);
          return current;
        };
        let result;
        try {
          result = await measure(name + ' ' + op, bytes, work, async () => {
            if (metrics) {
              const warmupCounters = await counters();
              if (process.env.TRACE_HTTP === '1')
                console.log(JSON.stringify({ op, warmupCounters }));
            }
            if (track) {
              baseline = await written(pid);
              initial = observe();
              timer = setInterval(observe, 25);
            }
            before = await sample(pid);
          });
        } finally {
          clearInterval(timer);
        }
        const after = await sample(pid);
        console.log(
          JSON.stringify({
            name,
            op,
            bytes,
            serverCpuSeconds: (after.cpu - before!.cpu) / ticks,
            serverPeakKiB: after.peakKiB,
            disk: track
              ? {
                  initial,
                  end: observe(),
                  peak,
                  written: (await written(pid)) - baseline,
                }
              : undefined,
            counters: metrics ? await counters() : undefined,
          })
        );
        results.push(result);
      });
      if (fileMode) {
        const stopping = performance.now();
        await server.stop();
        const stopMs = performance.now() - stopping;
        if (!reference) {
          const bytes = (file: string) =>
            statSync(path + '/' + service + '/' + file, {
              throwIfNoEntry: false,
            })?.size ?? 0;
          console.log(
            JSON.stringify({
              name,
              service,
              journalBytes:
                bytes('metadata.journal') + bytes('metadata.journal.1'),
              snapshotBytes: bytes('metadata.snapshot'),
              extentBytes: bytes('extents/00000001.dat'),
            })
          );
        }
        const startTime = performance.now();
        server = await start();
        await probe(server.port);
        console.log(
          JSON.stringify({
            name,
            service,
            stopMs,
            recoveryMs: performance.now() - startTime,
            recoveredDisk: track ? footprint(path) : undefined,
          })
        );
      }
      return results;
    } finally {
      if (server) await server.stop();
      await rm(path, { recursive: true, force: true });
    }
  };
  if (nativeOnly) {
    await run('fasrite');
    return;
  }
  const reference = await run('Azurite');
  const native = await run('fasrite');
  for (const [i, r] of native.entries()) {
    const baseline = reference[i];
    if (
      !r.errors &&
      !baseline.errors &&
      !r.warmupErrors &&
      !baseline.warmupErrors
    )
      console.log(
        JSON.stringify({
          operation: r.label,
          bytes: r.bytes,
          mode,
          comparableDurability: mode === 'memory',
          speedup: r.rps / baseline.rps,
          p99Reduction: 1 - r.p99ms / baseline.p99ms,
        })
      );
  }
};

/** Number of independent client streams. */
export const clients = Number(process.env.CLIENTS ?? 8);
/** Run setup outside the timed phase, with the same concurrency limit.
 * @param count Number of calls to issue.
 * @param init Setup request.
 */
export const populate = async (
  count: number,
  init: (i: number) => Promise<unknown>
) => {
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    !Number.isSafeInteger(clients) ||
    clients <= 0
  )
    throw new Error('Invalid benchmark size');
  await Promise.all(
    Array.from({ length: clients }, async (_, id) => {
      for (let i = id; i < count; i += clients) await init(i);
    })
  );
};
