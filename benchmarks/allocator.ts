// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
  appendFile,
} from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { connect, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import {
  account,
  blobSdk,
  key,
} from '../tests/compatibility/adapter/account.ts';
import { testPath } from '../tests/paths.ts';
import { measure } from './measure.ts';
import { sample } from './suite.ts';

const binary = testPath('fasrite');
const linked = process.env.JEMALLOC_BINARY;
const executable = (use: boolean) => (use && linked ? resolve(linked) : binary);
const library = process.env.JEMALLOC ?? 'libjemalloc.so.2';
const destination = process.env.BENCH_DIR ?? testPath('allocator');
const serverCpu = process.env.SERVER_CPU;
const storage = process.env.BENCH_STORAGE ?? testPath('.');
const pairs = Number(process.env.PAIRS ?? 10);
const requests = Number(process.env.REQUESTS ?? 512);
const phase = process.env.PHASE ?? 'compare';
assert(['noise', 'compare', 'repeat'].includes(phase));
assert(
  Number.isSafeInteger(pairs) &&
    pairs > 0 &&
    Number.isSafeInteger(requests) &&
    requests > 0
);
assert(
  !process.env.LD_PRELOAD && !process.env.MALLOC_CONF && !process.env.LD_DEBUG,
  'Run with an unmodified allocator environment'
);
await mkdir(destination, { recursive: true });
const output = resolve(destination, phase + '.jsonl');
const save = async (row: object) =>
  await appendFile(output, JSON.stringify(row) + '\n');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();
const providers = [];
for (const use of [false, true]) {
  const proc = spawnSync(executable(use), ['--version'], {
    env: {
      ...process.env,
      LD_DEBUG: 'bindings',
      LD_BIND_NOW: '1',
      LD_PRELOAD: use && !linked ? library : undefined,
      MALLOC_CONF: use ? 'stats_print:true' : undefined,
    },
    encoding: 'utf8',
    maxBuffer: 16 << 20,
  });
  assert.equal(proc.status, 0);
  const bindings = proc.stderr
    .split('\n')
    .filter(
      (line) =>
        line.includes('binding file ' + executable(use) + ' ') &&
        /symbol .(malloc|free)'/.test(line)
    );
  assert.equal(bindings.length, 2, 'Cannot verify malloc and free bindings');
  for (const line of bindings)
    assert(line.includes(use ? 'libjemalloc.so' : 'libc.so'), line);
  const version = use
    ? /^Version: "(.+)"/m.exec(proc.stderr)?.[1]
    : execFileSync('getconf', ['GNU_LIBC_VERSION'], {
        encoding: 'utf8',
      }).trim();
  assert(version);
  providers.push({ use, bindings, version });
}
await writeFile(
  resolve(destination, phase + '.json'),
  JSON.stringify(
    {
      revision,
      providers,
      phase,
      pairs,
      requests,
      serverCpu,
      storage,
      linked,
      primary: {
        idle: 'afterKiB',
        fragments: 'rps',
        get: 'MiBps',
        mixed: 'MiBps',
        blob: 'rps',
        queue: 'rps',
        table: 'rps',
      },
      node: process.version,
      cpus: /Cpus_allowed_list:\s+([^\n]+)/.exec(
        await readFile('/proc/self/status', 'utf8')
      )?.[1],
      compiler: execFileSync('g++', ['--version'], { encoding: 'utf8' }).split(
        '\n'
      )[0],
      kernel: execFileSync('uname', ['-srmo'], { encoding: 'utf8' }).trim(),
      configuration: 'defaults, no statistics or profiling',
    },
    null,
    2
  )
);
await writeFile(output, '', { flag: 'wx' });

type Mode = 'memory' | 'strict' | 'group' | 'idle';
const start = async (use: boolean, mode: Mode, root: string) => {
  const args = [
    '--silent',
    '--port',
    '0',
    '--buffers',
    '2',
    '--hash-workers',
    '0',
    ...(mode === 'idle'
      ? ['--echo', '--blobKeepAliveTimeout', '60']
      : ['--service', 'all']),
    ...(mode === 'memory' || mode === 'idle'
      ? ['--inMemoryPersistence']
      : ['--location', root, '--durability', mode]),
  ];
  const child = spawn(
    serverCpu ? 'taskset' : 'env',
    [
      ...(serverCpu ? ['-c', serverCpu, 'env'] : []),
      ...(use && !linked ? ['LD_PRELOAD=' + library] : []),
      executable(use),
      ...args,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], timeout: 180000 }
  );
  const closed = once(child, 'close');
  const agent = new Agent({ keepAlive: true });
  const stop = async () => {
    agent.destroy();
    child.kill();
    const [code, signal] = await closed;
    assert.equal(code, null);
    assert.equal(signal, 'SIGTERM');
  };
  try {
    const ports: number[] = [];
    for await (const line of createInterface({ input: child.stdout })) {
      const match = /^Listening on 127\.0\.0\.1:(\d+)$/.exec(line);
      assert(match, line);
      ports.push(Number(match[1]));
      if (ports.length === (mode === 'idle' ? 1 : 3)) break;
    }
    assert.equal(ports.length, mode === 'idle' ? 1 : 3);
    const pid = child.pid!;
    assert.equal(
      (await readFile('/proc/' + pid + '/maps', 'utf8')).includes(
        'libjemalloc.so'
      ),
      use
    );
    const stats = async () => {
      const { peakKiB } = await sample(pid);
      const cpuNs = Number(
        (await readFile('/proc/' + pid + '/schedstat', 'utf8')).split(' ')[0]
      );
      const rssKiB = Number(
        /VmRSS:\s+(\d+)/.exec(
          await readFile('/proc/' + pid + '/status', 'utf8')
        )?.[1]
      );
      return { cpuNs, rssKiB, peakKiB };
    };
    return { agent, ports, stats, stop };
  } catch (e) {
    await stop();
    throw e;
  }
};
type Server = Awaited<ReturnType<typeof start>>;

const idle = async (server: Server, count: number, size: number) => {
  const sockets: Socket[] = [];
  const payload = Buffer.alloc(size, 65);
  const packet = Buffer.concat([
    Buffer.from(
      'POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: ' +
        size +
        '\r\n\r\n'
    ),
    payload,
  ]);
  const open = async () => {
    const socket = connect(server.ports[0], '127.0.0.1');
    sockets.push(socket);
    socket.write(packet);
    let head = true,
      position = 0;
    do {
      let [data]: [Buffer] = (await once(socket, 'data')) as [Buffer];
      if (head) {
        const end = data.indexOf('\r\n\r\n');
        assert(end > 0 && data.subarray(0, 12).toString() === 'HTTP/1.1 200');
        data = data.subarray(end + 4);
        head = false;
      }
      assert(data.equals(payload.subarray(position, position + data.length)));
      position += data.length;
    } while (position < size);
    assert.equal(position, size);
  };
  try {
    const before = await server.stats();
    for (let at = 0; at < count; at += 80)
      await Promise.all(Array.from({ length: Math.min(80, count - at) }, open));
    const connected = await server.stats();
    await delay(150);
    const waiting = await server.stats();
    await Promise.all(
      sockets.map(async (socket) => {
        assert(!socket.readableEnded);
        const end = once(socket, 'end');
        socket.end();
        await end;
      })
    );
    await delay(100);
    const after = await server.stats();
    return {
      connectedKiB: connected.rssKiB,
      idleKiB: waiting.rssKiB,
      afterKiB: after.rssKiB,
      peakKiB: after.peakKiB,
      cpuNs: (after.cpuNs - before.cpuNs) / count,
      errors: 0,
      count,
    };
  } finally {
    for (const socket of sockets) socket.destroy();
  }
};

const sas = blobSdk
  .generateAccountSASQueryParameters(
    {
      expiresOn: new Date(Date.now() + 4 * 3600000),
      permissions: blobSdk.AccountSASPermissions.parse('rwdlacup'),
      services: 'bqt',
      resourceTypes: 'sco',
    },
    new blobSdk.StorageSharedKeyCredential(account, key)
  )
  .toString();

const client =
  ({ ports, agent }: Server) =>
  async (
    service: number,
    method: string,
    path: string,
    body: string | Buffer = '',
    headers: Record<string, string> = {},
    expected?: Buffer
  ) => {
    const req = request({
      host: '127.0.0.1',
      port: ports[service],
      agent,
      method,
      path: '/' + account + '/' + path + (path.includes('?') ? '&' : '?') + sas,
      headers: {
        'x-ms-version': '2023-11-03',
        'Content-Length': body.length.toString(),
        ...headers,
      },
    });
    req.end(body);
    const [res] = await once(req, 'response');
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const part of res) {
      if (expected)
        assert(part.equals(expected.subarray(length, length + part.length)));
      else chunks.push(part);
      length += part.length;
    }
    assert(
      res.statusCode >= 200 && res.statusCode < 300,
      method +
        ' ' +
        path.split('?')[0] +
        ' ' +
        res.statusCode +
        ' ' +
        res.headers['x-ms-error-code']
    );
    if (expected) assert.equal(length, expected.length);
    return { text: Buffer.concat(chunks).toString(), headers: res.headers };
  };

const block = { 'x-ms-blob-type': 'BlockBlob' };
const tableHeaders = {
  'Content-Type': 'application/json',
  Accept: 'application/json;odata=nometadata',
};
const message = (data: string) =>
  '<QueueMessage><MessageText>' + data + '</MessageText></QueueMessage>';
const runSmall = async (
  server: Server,
  service: number,
  concurrency: number
) => {
  const send = client(server);
  const payload = 'x'.repeat(256);
  const state = Array.from({ length: concurrency }, () => ({
    at: 0,
    id: '',
    receipt: '',
  }));
  if (service === 0) await send(0, 'PUT', 'small?restype=container');
  if (service === 1)
    await Promise.all(
      state.map(async (_, i) => await send(1, 'PUT', 'queue' + i))
    );
  if (service === 2)
    await send(
      2,
      'POST',
      'Tables',
      JSON.stringify({ TableName: 'Small' }),
      tableHeaders
    );
  return async (i: number) => {
    const s = state[i];
    const op = s.at++ % 4;
    if (service === 0) {
      const name = 'small/data' + i;
      if (op === 0 || op === 2)
        await send(0, 'PUT', name, op === 0 ? payload : 'y' + payload, block);
      if (op === 1) assert.equal((await send(0, 'GET', name)).text, payload);
      if (op === 3) await send(0, 'DELETE', name);
    } else if (service === 1) {
      const path = 'queue' + i + '/messages';
      if (op === 0) await send(1, 'POST', path, message(payload));
      if (op === 1) {
        const { text } = await send(1, 'GET', path);
        assert(text.includes('<MessageText>' + payload + '</MessageText>'));
        s.id = /<MessageId>([^<]+)/.exec(text)![1];
        s.receipt = /<PopReceipt>([^<]+)/.exec(text)![1];
      }
      const url =
        path + '/' + s.id + '?popreceipt=' + encodeURIComponent(s.receipt);
      if (op === 2)
        s.receipt = (
          await send(
            1,
            'PUT',
            url + '&visibilitytimeout=0',
            message('y' + payload)
          )
        ).headers['x-ms-popreceipt'];
      if (op === 3) await send(1, 'DELETE', url);
    } else {
      const entity = { PartitionKey: 'p', RowKey: String(i), value: payload };
      const path = "Small(PartitionKey='p',RowKey='" + i + "')";
      if (op === 0)
        await send(2, 'POST', 'Small', JSON.stringify(entity), tableHeaders);
      if (op === 1)
        assert.equal(
          JSON.parse((await send(2, 'GET', path, '', tableHeaders)).text).value,
          payload
        );
      if (op === 2)
        await send(
          2,
          'PUT',
          path,
          JSON.stringify({ ...entity, value: 'y' + payload }),
          { ...tableHeaders, 'If-Match': '*' }
        );
      if (op === 3) await send(2, 'DELETE', path, '', { 'If-Match': '*' });
    }
  };
};

const timed = async (
  server: Server,
  label: string,
  concurrency: number,
  count: number,
  bytes: number,
  op: (id: number) => Promise<void>
) => {
  process.env.CLIENTS = String(concurrency);
  process.env.REQUESTS = String(count);
  let start = 0;
  const result = await measure(label, bytes, op, async () => {
    start = (await server.stats()).cpuNs;
  });
  assert.equal(result.errors + result.warmupErrors, 0);
  const after = await server.stats();
  return {
    ...result,
    cpuNs: (after.cpuNs - start) / count,
    peakKiB: after.peakKiB,
    afterKiB: after.rssKiB,
  };
};

const exercise = async (
  server: Server,
  mode: Mode,
  name: string,
  parallel: number
) => {
  if (mode === 'idle')
    return await idle(server, parallel, name === 'body' ? 192 * 1024 : 0);
  const send = client(server);
  const service = ['blob', 'queue', 'table'].indexOf(name);
  if (service >= 0)
    return await timed(
      server,
      name,
      parallel,
      requests,
      256,
      await runSmall(server, service, parallel)
    );
  await send(0, 'PUT', 'large?restype=container');
  if (name === 'fragments') {
    const parts = parallel;
    const payload = Buffer.alloc((1 << 20) / parts, 65);
    await send(0, 'PUT', 'large/append', '', {
      'x-ms-blob-type': 'AppendBlob',
    });
    await send(0, 'PUT', 'large/page', '', {
      'x-ms-blob-type': 'PageBlob',
      'x-ms-blob-content-length': '1048576',
    });
    const append = async (data: Buffer) =>
      await send(0, 'PUT', 'large/append?comp=appendblock', data);
    const patch = async (start: number, data: Buffer) =>
      await send(0, 'PUT', 'large/page?comp=page', data, {
        'x-ms-page-write': 'update',
        'x-ms-range': 'bytes=' + start + '-' + (start + data.length - 1),
      });
    for (let i = 0; i < parts; ++i) {
      await append(payload);
      await patch(i * payload.length, payload);
    }
    let at = 0;
    const update = Buffer.alloc(512, 65);
    const result = await timed(server, name, 1, 120, 512, async () => {
      const n = at++;
      if (n % 3 === 0)
        await send(
          0,
          'GET',
          'large/append',
          '',
          { Range: 'bytes=524032-524543' },
          update
        );
      if (n % 3 === 1) await append(update);
      if (n % 3 === 2) await patch((n % 2048) * 512, update);
    });
    await send(0, 'GET', 'large/page', '', {}, Buffer.alloc(1 << 20, 65));
    await send(0, 'DELETE', 'large/page');
    await send(0, 'DELETE', 'large/append');
    return { ...result, afterKiB: (await server.stats()).rssKiB };
  }
  const bytes = 64 << 20;
  const data = Buffer.alloc(bytes, 42);
  await send(0, 'PUT', 'large/file', data, block);
  const read = async () => {
    await send(0, 'GET', 'large/file', '', {}, data);
  };
  if (name === 'get')
    return await timed(server, name, parallel, 8, bytes, read);
  const operations = await Promise.all(
    [0, 1, 2].map(async (i) => await runSmall(server, i, 1))
  );
  const latencies: number[][] = [[], [], []];
  let running = true;
  const background = operations.map(async (op, i) => {
    while (running) {
      const start = performance.now();
      await op(0);
      latencies[i].push(performance.now() - start);
    }
  });
  try {
    const result = await timed(server, name, parallel, 8, bytes, read);
    return {
      ...result,
      small: latencies.map((values) => {
        values.sort((a, b) => a - b);
        return {
          count: values.length,
          p99ms: values[Math.ceil(0.99 * values.length) - 1],
        };
      }),
    };
  } finally {
    running = false;
    await Promise.all(background);
  }
};

const cases: [Mode, string, number][] = [];
for (const mode of ['memory', 'strict', 'group'] as const)
  for (const name of ['blob', 'queue', 'table'])
    for (const n of [1, 8, 32]) cases.push([mode, name, n]);
for (const n of [1, 128, 1024]) cases.push(['memory', 'fragments', n]);
for (const n of [1, 4])
  for (const name of ['get', 'mixed']) cases.push(['memory', name, n]);
for (const n of [1000, 10000])
  for (const name of ['empty', 'body']) cases.push(['idle', name, n]);
const filter = new RegExp(process.env.CASES ?? '.');
for (let pair = 0; pair < pairs; ++pair) {
  for (const [mode, name, n] of cases) {
    const id = [mode, name, n].join('/');
    if (!filter.test(id)) continue;
    for (const index of [0, 1]) {
      const use = phase !== 'noise' && index !== pair % 2;
      const root = await mkdtemp(resolve(storage, 'allocator-store-'));
      const row = { id, mode, name, n, pair, index, use, phase, retries: 0 };
      try {
        const server = await start(use, mode, root);
        const disk = mode === 'strict' || mode === 'group';
        let result;
        try {
          result = await exercise(server, mode, name, n);
          if (disk) {
            const send = client(server);
            await send(0, 'PUT', 'restart?restype=container');
            await send(0, 'PUT', 'restart/data', 'saved', block);
          }
        } finally {
          await server.stop();
        }
        if (disk) {
          const restored = await start(use, mode, root);
          try {
            assert.equal(
              (await client(restored)(0, 'GET', 'restart/data')).text,
              'saved'
            );
          } finally {
            await restored.stop();
          }
        }
        await save({ ...row, ...result });
      } catch (error) {
        await save({ ...row, errors: 1 });
        throw error;
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
}
