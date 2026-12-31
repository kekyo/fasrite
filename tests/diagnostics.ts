// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { testPath } from './paths.ts';
import {
  blobSdk,
  connectionString,
  queues,
  tableClient,
} from './compatibility/adapter/account.ts';

const memcheck = process.argv[2] === 'valgrind';
const run = async (
  name: string,
  args: string[],
  exercise: ((port: number) => Promise<void>) | undefined,
  env: NodeJS.ProcessEnv = {},
  expected = 0
) => {
  const binary = testPath(name);
  const command = memcheck ? 'valgrind' : binary;
  const options = memcheck
    ? [
        '--tool=memcheck',
        '--leak-check=full',
        '--show-leak-kinds=all',
        '--errors-for-leak-kinds=' +
          (expected === 71 ? 'none' : 'definite,indirect,possible'),
        '--error-exitcode=99',
        '--log-file=' + testPath('logs/memcheck.%p'),
        binary,
      ]
    : [];
  const child = spawn(
    command,
    [
      ...options,
      ...args,
      ...(exercise
        ? [
            '--silent',
            ...(!args.includes('--location') ? ['--inMemoryPersistence'] : []),
            '--port',
            '0',
          ]
        : []),
    ],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { ...process.env, ...env, FASRITE_STOP_ON_EOF: '1' },
      timeout: 90000,
    }
  );
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  try {
    if (exercise) {
      const [line] = await Promise.race([once(lines, 'line'), exited]);
      const match = /^Listening on 127\.0\.0\.1:(\d+)$/.exec(String(line));
      assert(match, 'Listener failed to start');
      await exercise(Number(match[1]));
    }
    child.stdin.end();
    const [code, signal] = await exited;
    console.log({ binary, pid: child.pid, code, signal });
    assert.equal(signal, null);
    if (memcheck) {
      const log = await readFile(
        testPath('logs/memcheck.' + child.pid),
        'utf8'
      );
      assert(
        /ERROR SUMMARY: 0 errors/.test(log),
        'Memcheck failed for PID ' + child.pid
      );
    }
    assert.equal(code, expected);
  } finally {
    child.kill();
    await exited;
    lines.close();
  }
};
if (memcheck) await run('checksum', ['--verify'], undefined);
for (const count of [1, 8]) {
  await run('fasrite', ['--echo'], async (port) => {
    const url = 'http://127.0.0.1:' + port;
    await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const body = 'echo' + i;
        const res = await fetch(url, {
          method: 'POST',
          body,
          headers: { Connection: 'close' },
        });
        assert.equal(await res.text(), body);
      })
    );
    if (count > 1) {
      const socket = createConnection(port, '127.0.0.1');
      await once(socket, 'connect');
      socket.end(
        'POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 1000\r\n\r\nshort'
      );
      socket.resume();
      await once(socket, 'close');
    }
  });
}
const container = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('diagnostic');
const key = { partitionKey: 'p', rowKey: 'r' };
const root = await mkdtemp(testPath('store-'));
try {
  for (const service of ['blob', 'queue', 'table']) {
    for (const create of [true, false]) {
      await run(
        'fasrite',
        ['--service', service, '--location', root],
        async (port) => {
          if (service === 'blob') {
            const c = container(port);
            const blob = c.getBlockBlobClient('body');
            if (create) {
              await c.create();
              await blob.upload('hello', 5);
            }
            assert.equal(String(await blob.downloadToBuffer()), 'hello');
          } else if (service === 'queue') {
            const queue = queues(port).getQueueClient('messages');
            if (create) {
              await queue.create();
              await queue.sendMessage('hello');
            }
            assert.equal(
              (await queue.peekMessages()).peekedMessageItems[0].messageText,
              'hello'
            );
          } else {
            const table = tableClient(port, 'Records');
            if (create) {
              await table.createTable();
              await table.createEntity({ ...key, value: 'hello' });
            }
            assert.equal((await table.getEntity('p', 'r')).value, 'hello');
          }
        }
      );
    }
  }
  await run(
    'fasrite-test',
    ['--location', root, '--durability', 'group'],
    async (port) => {
      await assert.rejects(container(port).setMetadata({ test: 'failed' }), {
        statusCode: 500,
      });
    },
    { FASRITE_FAIL_AT: 'journal-write' }
  );
  await run(
    'fasrite-test',
    ['--location', root, '--durability', 'group'],
    async (port) => {
      const blob = container(port).getAppendBlobClient('append');
      await blob.create();
      const data = Buffer.alloc(1024, 65);
      for (let i = 0; i < 64; ++i) await blob.appendBlock(data, data.length);
      await assert.rejects(blob.appendBlock(data, data.length));
    },
    { FASRITE_CUT_AT: 'append-written' },
    71
  );
} finally {
  await rm(root, { recursive: true });
}
