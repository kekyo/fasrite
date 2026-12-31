// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { checkShutdown } from '../../shutdown.ts';
import { checkArguments, checkListeners } from '../../cli.ts';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { blobSdk, connectionString } from '../adapter/account.ts';
import { startServerAt } from '../../server.ts';

if (process.platform !== 'win32') throw Error('Requires native Windows');
const binary = resolve('build/windows/fasrite.exe');
process.env.FASRITE_BINARY = binary;
process.env.NO_PROXY = '*';
await checkArguments();
await checkListeners();
console.log('CLI arguments passed');
const sandbox = await mkdtemp(resolve('build', 'iocp-'));

// This is an independent run on Windows. Its results must never be counted
// as Linux passes, especially for platform-guarded assertions.
const official = (
  suite: string,
  expected: number,
  mode?: string,
  port?: number
) => {
  const service = suite.split('/')[0];
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      './tests/compatibility/adapter/' + (port ? 'factory' : 'native') + '.ts',
      'deps/azurite/node_modules/mocha/bin/mocha.js',
      '--exit',
      '--timeout',
      '30000',
      '--reporter',
      'dot',
      'deps/azurite/dist/tests/' + suite + '.test.js',
    ],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 180000,
      env: {
        ...process.env,
        FASRITE_MODE: mode,
        FASRITE_NATIVE_DRIVER: resolve('build/windows/native-driver.exe'),
        FASRITE_NATIVE_SUITE: port ? undefined : suite,
        FASRITE_TEST_PORT: port?.toString(),
        FASRITE_TEST_SERVICE: service,
        AZURITE_TEST_INMEMORYPERSISTENCE:
          mode === 'memory' ? 'true' : undefined,
        AZURITE_LIVE_TEST_CONNECTION_STRING:
          port && service === 'blob' ? connectionString(port) : undefined,
      },
    }
  );
  console.log(suite, mode ?? '', result.stdout);
  if (result.status !== 0) console.error(result.stderr);
  if (result.error) throw result.error;
  assert.equal(result.status, 0);
  assert.equal(Number(/(\d+) passing/.exec(result.stdout)?.[1]), expected);
  assert.doesNotMatch(result.stdout, /\d+ pending/);
};

const testServer = async (name: string, fault?: string, cut?: string) => {
  process.env.FASRITE_BINARY =
    fault || cut ? resolve('build/windows/fasrite-test.exe') : binary;
  if (fault) process.env.FASRITE_FAIL_AT = fault;
  if (cut) process.env.FASRITE_CUT_AT = cut;
  try {
    const server = await startServerAt(
      0,
      '--location',
      resolve(sandbox, name),
      '--durability',
      'group'
    );
    const container = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(server.port),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('durable');
    return {
      ...server,
      container,
      blob: container.getBlockBlobClient('payload'),
    };
  } finally {
    process.env.FASRITE_BINARY = binary;
    delete process.env.FASRITE_FAIL_AT;
    delete process.env.FASRITE_CUT_AT;
  }
};

const resetDuringUpload = async () => {
  const child = spawn(binary, [
    '--echo',
    '--port',
    '0',
    '--inMemoryPersistence',
    '--silent',
  ]);
  const closed = once(child, 'close');
  let errors = '';
  child.stderr.on('data', (data) => {
    errors += data;
  });
  try {
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([once(lines, 'line'), closed]);
    const port = Number(String(line).split(':').pop());
    const socket = connect(port, '127.0.0.1');
    try {
      socket.write(
        'POST / HTTP/1.1\r\nHost: localhost\r\nExpect: 100-continue\r\nContent-Length: 512\r\n\r\n'
      );
      const [ready] = await once(socket, 'data');
      assert.match(ready.toString(), /^HTTP\/1\.1 100 Continue/);
      const done = once(socket, 'close');
      socket.resetAndDestroy();
      await done;
    } finally {
      socket.destroy();
    }
    const next = await fetch('http://127.0.0.1:' + port + '/', {
      method: 'POST',
      body: 'intact',
    });
    assert.equal(await next.text(), 'intact');
  } finally {
    child.kill();
    await closed;
  }
  assert.equal(errors, '');
  console.log('Winsock reset and subsequent request passed');
};

const recovery = async () => {
  const bytes = Buffer.alloc(8 << 20, 65);
  let server = await testServer('abort');
  try {
    await server.container.create();
    await server.blob.upload(bytes, bytes.length);
    const response = await server.blob.download();
    (response.readableStreamBody as import('node:stream').Readable).destroy();
    assert.ok((await server.blob.downloadToBuffer()).equals(bytes));
  } finally {
    await server.stop();
  }
  server = await testServer('abort');
  try {
    assert.ok((await server.blob.downloadToBuffer()).equals(bytes));
  } finally {
    await server.stop();
  }
  console.log('IOCP disconnect, new download and restart passed');
  for (const fault of ['write', 'data-sync', 'journal-write', 'journal-sync']) {
    server = await testServer(fault);
    try {
      await server.container.create();
      await server.blob.upload('old', 3);
    } finally {
      await server.stop();
    }
    server = await testServer(fault, fault);
    try {
      const body = 'new'.repeat(fault.startsWith('journal') ? 1 : 4096);
      await assert.rejects(server.blob.upload(body, body.length), {
        statusCode: 500,
      });
      assert.equal((await server.blob.downloadToBuffer()).toString(), 'old');
    } finally {
      await server.stop();
    }
    server = await testServer(fault);
    try {
      const restored = (await server.blob.downloadToBuffer()).toString();
      assert.ok(
        restored === 'old' || (fault === 'journal-sync' && restored === 'new')
      );
      console.log(fault, 'passed, restored', restored);
    } finally {
      await server.stop();
    }
  }
  for (const point of ['switch', 'snapshot-ready', 'published', 'retired']) {
    server = await testServer(point, undefined, point);
    try {
      await server.container.create();
      await server.blob.upload('old', 3);
      // The third operation starts the checkpoint. It can lose its reply.
      try {
        await server.container.getBlockBlobClient('third').upload('new', 3);
      } catch {
        // Require the expected process exit independently of the SDK error.
      }
      for (let i = 0; i < 100 && server.running(); ++i) await delay(50);
      assert.equal(server.running(), false);
      assert.equal(server.exitCode(), 71);
    } finally {
      await server.stop();
    }
    server = await testServer(point);
    try {
      assert.equal((await server.blob.downloadToBuffer()).toString(), 'old');
      assert.equal(
        (
          await server.container.getBlockBlobClient('third').downloadToBuffer()
        ).toString(),
        'new'
      );
      console.log(point, 'recovery passed');
    } finally {
      await server.stop();
    }
  }
};

try {
  for (const service of ['blob', 'all'] as const)
    await checkShutdown('SIGINT', service);
  console.log('Console Ctrl+C and multiple accounts restored successfully');
  await resetDuringUpload();
  await recovery();
  official('common/EnvironmentFunctions', 49);
  official('common/generatedSerializer', 3);
  for (const mode of ['memory', 'file']) {
    for (const [service, suite, port, count] of [
      ['blob', 'blob/apis/blockblob', 0, 91],
      ['queue', 'queue/apis/messages', 11001, 9],
      ['table', 'table/apis/table', 11002, 15],
    ] as const) {
      const server = await startServerAt(
        port,
        '--service',
        service,
        ...(mode === 'file' ? ['--location', resolve(sandbox, service)] : [])
      );
      try {
        official(suite, count, mode, server.port);
      } finally {
        await server.stop();
      }
    }
  }
} finally {
  await rm(sandbox, { recursive: true, force: true });
}
