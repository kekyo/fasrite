import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startServer } from '../tests/server.ts';
import {
  blobSdk,
  connectionString,
} from '../tests/compatibility/adapter/account.ts';
import { measure } from './measure.ts';

const fileMode = process.env.MODE === 'file';
const startReference = async (path: string) => {
  const child = spawn(
    process.execPath,
    [
      resolve('deps/azurite/dist/src/blob/main.js'),
      '--blobPort',
      '0',
      '--silent',
      '--disableTelemetry',
      ...(fileMode ? [] : ['--inMemoryPersistence']),
    ],
    { cwd: path, stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  for await (const line of lines) {
    const match = /successfully listens on http:\/\/127\.0\.0\.1:(\d+)/.exec(
      line
    );
    if (match)
      return {
        pid: child.pid!,
        port: Number(match[1]),
        stop: async () => {
          child.kill();
          await exited;
        },
      };
  }
  throw new Error('Azurite startup failed');
};

const sample = async (pid: number) => {
  const fields = (await readFile('/proc/' + pid + '/stat', 'utf8')).split(' ');
  const status = await readFile('/proc/' + pid + '/status', 'utf8');
  return {
    cpu: Number(fields[13]) + Number(fields[14]),
    peakKiB: Number(/VmHWM:\s+(\d+)/.exec(status)?.[1]),
  };
};
const ticks = Number(execFileSync('getconf', ['CLK_TCK']));
const cases = (process.env.SIZES ?? '0,1024,65536').split(',').map(Number);
const run = async (name: string) => {
  const path = await mkdtemp(resolve('build', 'bench-'));
  const server =
    name === 'Azurite'
      ? await startReference(path)
      : await startServer(...(fileMode ? ['--location', path] : []));
  const rev = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: name === 'Azurite' ? 'deps/azurite' : '.',
    encoding: 'utf8',
  }).trim();
  console.log(
    JSON.stringify({
      name,
      rev,
      mode: fileMode ? 'file' : 'memory',
      node: process.version,
      sync: fileMode
        ? name === 'Azurite'
          ? 'periodic metadata autosave'
          : 'sync before response'
        : undefined,
    })
  );
  try {
    const service = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port),
      { retryOptions: { maxTries: 1 } }
    );
    const container = service.getContainerClient('benchmark');
    await container.create();
    const client = (id: number) => container.getBlockBlobClient('blob-' + id);
    const results = [];
    for (const bytes of cases) {
      const body = Buffer.alloc(bytes, 97);
      for (const op of ['PUT', 'GET']) {
        const before = await sample(server.pid);
        const result = await measure(name + ' ' + op, bytes, async (id) => {
          const blob = client(id);
          if (op === 'PUT') await blob.upload(body, bytes);
          else {
            const reply = await blob.download(0);
            let size = 0;
            for await (const data of reply.readableStreamBody!)
              size += data.length;
            if (size !== bytes) throw new Error('Length mismatch');
          }
        });
        const after = await sample(server.pid);
        console.log(
          JSON.stringify({
            op,
            bytes,
            serverCpuSeconds: (after.cpu - before.cpu) / ticks,
            serverPeakKiB: after.peakKiB,
          })
        );
        results.push(result);
      }
    }
    await container.delete();
    return results;
  } finally {
    await server.stop();
    await rm(path, { recursive: true });
  }
};
const reference = await run('Azurite');
const native = await run('fasrite');
for (const [i, r] of native.entries()) {
  const baseline = reference[i];
  if (!fileMode && !r.errors && !baseline.errors)
    console.log(
      JSON.stringify({
        operation: r.label,
        bytes: r.bytes,
        speedup: r.rps / baseline.rps,
        p99Reduction: 1 - r.p99ms / baseline.p99ms,
      })
    );
}
