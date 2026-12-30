// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { resolve } from 'node:path';
import { testPath, traceChild } from '../paths.ts';
import { test, expect } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { startServer } from '../server.ts';
import {
  account,
  blobSdk,
  connectionString,
  key,
  tableSdk,
} from '../compatibility/adapter/account.ts';

const [executable, ...args] =
  process.env.FASRITE_WINE === '1'
    ? ['wine', 'build/windows/fasrite.exe']
    : [testPath('fasrite')];
test('CLI version flags report the native program and exit', async () => {
  const fasrite = execFileSync('screw-up', ['format', '-e', '{version}'], {
    encoding: 'utf8',
  }).trim();
  const azurite = JSON.parse(
    await readFile('deps/azurite/package.json', 'utf8')
  );
  const revision = execFileSync(
    'git',
    ['-C', 'deps/azurite', 'rev-parse', 'HEAD'],
    {
      encoding: 'utf8',
    }
  ).slice(0, 7);
  const banner = `fasrite ${fasrite} (based on Azurite ${azurite.version}, ${revision})`;
  const run = (flag: string) =>
    execFileSync(executable, [...args, flag], {
      timeout: 5000,
      encoding: 'utf8',
    }).trim();
  for (const flag of ['--version', '-v', 'version'])
    expect(run(flag)).toBe(banner);
  for (const flag of ['--help', '-h', 'help'])
    expect(run(flag).split(/\r?\n/)[0]).toBe(banner);
});
test('access log reports the actual response without a SAS signature', async () => {
  const child = spawn(executable, [
    ...args,
    '--port',
    '0',
    '--accessLog',
    '--inMemoryPersistence',
  ]);
  traceChild(child);
  const stopped = once(child, 'exit');
  try {
    const ready = createInterface({ input: child.stdout });
    const logs = createInterface({ input: child.stderr });
    const [line] = await once(ready, 'line');
    const entry = once(logs, 'line');
    const r = await fetch(
      'http://' + line.split(' ')[2] + '/' + account + '?comp=list&sig=private'
    );
    await r.text();
    const [record] = await entry;
    expect(record).toContain('HTTP/1.1" ' + r.status + ' ');
    expect(record).toContain('sig=[redacted]');
    expect(record).not.toContain('private');
  } finally {
    child.kill();
    await stopped;
  }
});

for (const mode of ['memory', 'file']) {
  const withService = async (
    service: string,
    run: (port: number) => Promise<void>
  ) => {
    const path = await mkdtemp(resolve('build', 'alternatives-'));
    try {
      const s = await startServer(
        '--service',
        service,
        ...(mode === 'file' ? ['--location', path] : [])
      );
      try {
        await run(s.port);
      } finally {
        await s.stop();
      }
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  };
  test(
    mode +
      ' lists staged and committed blocks through the SDK and signed REST requests',
    async () => {
      await withService('blob', async (port) => {
        const container = blobSdk.BlobServiceClient.fromConnectionString(
          connectionString(port),
          { retryOptions: { maxTries: 1 } }
        ).getContainerClient('staged');
        await container.create();
        const client = container.getBlockBlobClient('item');
        await client.stageBlock('MQ==', 'abc', 3);
        for (const committed of [false, true]) {
          if (committed) await client.commitBlockList(['MQ==']);
          for (const include of [false, true]) {
            const names = [];
            for await (const item of container.listBlobsFlat({
              includeUncommitedBlobs: include,
            }))
              names.push(item.name);
            expect(names).toEqual(committed || include ? ['item'] : []);
            const result = await list(
              port,
              include ? 'include=uncommittedblobs' : ''
            );
            expect(result).toEqual(names);
          }
        }
      });
    }
  );
  test(
    mode + ' distinguishes encoded plus and space in Shared Key list prefixes',
    async () => {
      await withService('blob', async (port) => {
        const container = blobSdk.BlobServiceClient.fromConnectionString(
          connectionString(port)
        ).getContainerClient('staged');
        await container.create();
        for (const name of ['a b', 'a+b'])
          await container.getBlockBlobClient(name).upload('', 0);
        for (const [raw, decoded] of [
          ['a+b', 'a b'],
          ['a%20b', 'a b'],
          ['a%2Bb', 'a+b'],
        ]) {
          expect(
            await list(port, 'prefix=' + raw, 'prefix=' + decoded)
          ).toEqual([decoded]);
          await list(
            port,
            'prefix=' + raw,
            'prefix=' + (decoded === 'a b' ? 'a+b' : 'a b'),
            403
          );
        }
      });
    }
  );
  test(
    mode + ' refuses premium page tiers on the standard account',
    async () => {
      await withService('blob', async (port) => {
        const container = blobSdk.BlobServiceClient.fromConnectionString(
          connectionString(port)
        ).getContainerClient('pages');
        await container.create();
        const page = container.getPageBlobClient('page');
        await page.create(2560);
        const before = (await page.getProperties()).accessTier;
        for (const tier of ['P10', 'P20', 'P30', 'P40', 'P50']) {
          await expect(page.setAccessTier(tier)).rejects.toMatchObject({
            statusCode: 409,
            code: 'InvalidBlobType',
          });
          expect((await page.getProperties()).accessTier).toBe(before);
        }
      });
    }
  );
  test(
    mode + ' separates SDK transport refusal from Table HTTP bearer rejection',
    async () => {
      await withService('table', async (port) => {
        const root = 'http://127.0.0.1:' + port + '/' + account;
        const client = new tableSdk.TableClient(
          root,
          'PlainHTTP',
          {
            getToken: async () => ({
              token: 'emulator',
              expiresOnTimestamp: Date.now() + 60000,
            }),
          },
          { retryOptions: { maxRetries: 0 } }
        );
        await expect(client.createTable()).rejects.toThrow(/https|insecure/i);
        const result = await fetch(root + '/Tables', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer emulator',
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'x-ms-version': '2019-02-02',
          },
          body: JSON.stringify({ TableName: 'PlainHTTP' }),
        });
        expect(result.status).toBe(403);
        await result.text();
      });
    }
  );
}

// Supply wire bytes and the signed query independently to detect a mismatch
// even when the SDK normally normalizes the URL before signing it.
const list = async (
  port: number,
  wire: string,
  signed = wire,
  status = 200
) => {
  const path = '/' + account + '/staged';
  const date = new Date().toUTCString();
  const fields = ['comp:list', 'restype:container'];
  if (signed) fields.push(signed.replace('=', ':'));
  const text =
    'GET' +
    '\n'.repeat(12) +
    'x-ms-date:' +
    date +
    '\n/' +
    account +
    path +
    '\n' +
    fields.sort().join('\n');
  const signature = createHmac('sha256', Buffer.from(key, 'base64'))
    .update(text)
    .digest('base64');
  const url =
    'http://127.0.0.1:' +
    port +
    path +
    '?comp=list&restype=container' +
    (wire ? '&' + wire : '');
  const r = await fetch(url, {
    headers: {
      'x-ms-date': date,
      Authorization: 'SharedKey ' + account + ':' + signature,
    },
  });
  const body = await r.text();
  expect(r.status).toBe(status);
  return Array.from(body.matchAll(/<Name>([^<]+)<\/Name>/g), (m) => m[1]);
};
