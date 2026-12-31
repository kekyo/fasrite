// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import {
  account,
  key,
  connectionString,
  blobSdk,
} from './compatibility/adapter/account.ts';
import { exercise } from './packages/smoke.ts';
import { testPath, traceChild } from './paths.ts';

/** Stop live connections immediately after a write and verify both accounts.
 * @param signal Console interrupt or Linux termination signal.
 * @param service Single listener or all three services.
 */
export const checkShutdown = async (
  signal: 'SIGINT' | 'SIGTERM',
  service: 'all' | 'blob'
) => {
  const windows = process.platform === 'win32';
  const root = await mkdtemp(testPath('shutdown-'));
  const binary = testPath(
    windows ? 'windows/fasrite-test.exe' : 'fasrite-test'
  );
  const args = [
    '--service',
    service,
    '--port',
    '0',
    '--silent',
    '--location',
    root,
  ];
  try {
    for (const write of [true, false]) {
      const child = spawn(
        windows ? resolve('build/windows/console.exe') : binary,
        windows ? [binary, ...args] : args,
        {
          env: {
            ...process.env,
            FASRITE_PERIODIC: 'timer',
            AZURITE_ACCOUNTS: account + ':' + key + ';another:' + key,
          },
          stdio: ['pipe', 'pipe', 'inherit'],
          timeout: 45000,
        }
      );
      traceChild(child);
      const done = once(child, 'close');
      try {
        const ports = [];
        for await (const line of createInterface({ input: child.stdout })) {
          ports.push(Number(line.split(':').at(-1)));
          if (ports.length === (service === 'all' ? 3 : 1)) break;
        }
        assert.equal(ports.length, service === 'all' ? 3 : 1);
        if (service === 'all') await exercise(ports, write);
        const c = blobSdk.BlobServiceClient.fromConnectionString(
          connectionString(ports[0]).replaceAll(account, 'another'),
          { retryOptions: { maxTries: 1 } }
        ).getContainerClient('smoke');
        const b = c.getBlockBlobClient('hello');
        const body = Buffer.alloc(65536, 42);
        if (write) {
          await c.create();
          await b.upload(body, body.length);
        }
        assert((await b.downloadToBuffer()).equals(body));
      } finally {
        if (windows) child.stdin.end('c');
        else child.kill(signal);
        assert.equal((await done)[0], 0);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
