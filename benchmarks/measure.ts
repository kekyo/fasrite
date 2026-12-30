import { performance } from 'node:perf_hooks';

const warmup = 3;
/** Compute how many distinct inputs are consumed by a benchmark run.
 * @returns Total number of warm-up and measured operations.
 */
export const samplesWithWarmup = () =>
  Number(process.env.REQUESTS ?? 2000) +
  warmup * Number(process.env.CLIENTS ?? 8);

/**
 * Warm up and measure a fixed number of operations over independent clients.
 * @param label Workload and target.
 * @param bytes Payload bytes per operation.
 * @param run One operation, rejecting on transport or protocol failure.
 * @param ready Reset optional profiling after warmup.
 * @returns Successful throughput and latency distribution.
 */
export const measure = async (
  label: string,
  bytes: number,
  run: (id: number) => Promise<void>,
  ready: (() => Promise<void>) | undefined = undefined
) => {
  const concurrency = Number(process.env.CLIENTS ?? 8);
  const count = Number(process.env.REQUESTS ?? 2000);
  if (![concurrency, count].every((n) => Number.isSafeInteger(n) && n > 0))
    throw new Error('Invalid sample size');
  const clients = Array.from({ length: concurrency }, (_, i) => i);
  for (let i = 0; i < warmup; ++i) await Promise.all(clients.map(run));
  await ready?.();
  const latencies: number[] = [];
  let errors = 0;
  const start = performance.now();
  await Promise.all(
    clients.map(async (id) => {
      for (let n = id; n < count; n += concurrency) {
        const t = performance.now();
        try {
          await run(id);
          latencies.push(performance.now() - t);
        } catch (error) {
          if (!errors++) console.error(error);
        }
      }
    })
  );
  const seconds = (performance.now() - start) / 1000;
  latencies.sort((a, b) => a - b);
  const percentile = (p: number) =>
    latencies[Math.ceil(latencies.length * p) - 1];
  const rps = latencies.length / seconds;
  const result = {
    label,
    concurrency,
    count,
    bytes,
    errors,
    errorRate: errors / count,
    rps,
    MiBps: (bytes * rps) / 1048576,
    p50ms: percentile(0.5),
    p95ms: percentile(0.95),
    p99ms: percentile(0.99),
  };
  console.log(JSON.stringify(result));
  if (errors) process.exitCode = 1;
  return result;
};
