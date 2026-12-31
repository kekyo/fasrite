// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { launchServer, startConfiguredServerAt } from '../server.ts';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import {
  blobSdk,
  account,
  key,
  connectionString,
  queues,
  tableClient,
} from '../compatibility/adapter/account.ts';

test('serve all three protocols in one process with independent stores', async () => {
  const process = launchServer(['--service', 'all', '--port', '0']);
  const exit = once(process, 'exit');
  try {
    const ports = [];
    for await (const line of createInterface({ input: process.stdout })) {
      const port = Number(line.split(':').at(-1));
      ports.push(port);
      if (ports.length === 3) break;
    }
    expect(new Set(ports).size).toBe(3);
    const blob = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(ports[0])
    ).getContainerClient('shared');
    const queue = queues(ports[1]).getQueueClient('shared');
    const table = tableClient(ports[2], 'shared');
    await Promise.all([blob.create(), queue.create(), table.createTable()]);
    await Promise.all([
      blob.getBlockBlobClient('message').upload('X', 1),
      queue.sendMessage('Y'),
      table.createEntity({ partitionKey: 'p', rowKey: 'r', Data: 'Z' }),
    ]);
    expect(
      (await blob.getBlockBlobClient('message').downloadToBuffer()).toString()
    ).toBe('X');
    expect((await queue.peekMessages()).peekedMessageItems[0].messageText).toBe(
      'Y'
    );
    expect((await table.getEntity('p', 'r')).Data).toBe('Z');
  } finally {
    process.kill();
    await exit;
  }
});

test('separate accounts retain independent copies after deletion and restart', async () => {
  const path = await mkdtemp(resolve('build', 'accounts-'));
  const other = Buffer.from('independent account test secret').toString(
    'base64'
  );
  const start = () =>
    startConfiguredServerAt(
      0,
      account + ':' + key + ';another:' + other,
      // Unix signals terminate Wine without a Windows console interrupt.
      ...(process.env.FASRITE_WINE === '1' ? ['--durability', 'group'] : []),
      '--location',
      path
    );
  let server = await start();
  const client = (name: string, secret: string) =>
    new blobSdk.BlobServiceClient(
      'http://127.0.0.1:' + server.port + '/' + name,
      new blobSdk.StorageSharedKeyCredential(name, secret),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('shared');
  try {
    const a = client(account, key),
      b = client('another', other);
    await a.create();
    await b.create();
    await expect(client('another', key).getProperties()).rejects.toMatchObject({
      statusCode: 403,
    });
    const source = a.getBlockBlobClient('name'),
      target = b.getBlockBlobClient('name');
    await source.upload('one', 3);
    await target.upload('two', 3);
    await expect(target.syncCopyFromURL(source.url)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect((await target.downloadToBuffer()).toString()).toBe('two');
    await target.syncCopyFromURL(
      await source.generateSasUrl({
        permissions: blobSdk.BlobSASPermissions.parse('r'),
        expiresOn: new Date(Date.now() + 60_000),
      })
    );
    await a.delete();
    await server.stop();
    server = await start();
    expect(
      (
        await client('another', other)
          .getBlockBlobClient('name')
          .downloadToBuffer()
      ).toString()
    ).toBe('one');
  } finally {
    await server.stop();
    await rm(path, { recursive: true, force: true });
  }
});

test('copy hashes a pinned payload once and never trusts writable properties', async () => {
  const path = await mkdtemp(resolve('build', 'digest-'));
  const server = await startConfiguredServerAt(
    0,
    account + ':' + key + ';another:' + key,
    '--metrics',
    '--location',
    path
  );
  const host = 'http://127.0.0.1:' + server.port;
  const sample = async () => (await fetch(host + '/__fasrite/metrics')).json();
  const client = (name: string) =>
    new blobSdk.BlobServiceClient(
      host + '/' + name,
      new blobSdk.StorageSharedKeyCredential(name, key)
    ).getContainerClient('payload');
  try {
    const a = client(account),
      b = client('another');
    await a.create();
    await b.create();
    const data = Buffer.alloc(512 * 1024 + 13, 42);
    const source = a.getBlockBlobClient('from');
    const destination = b.getBlockBlobClient('to');
    const expiresOn = new Date(Date.now() + 60_000);
    const signed = (blob: typeof source, permission: string) =>
      blob.generateSasUrl({
        permissions: blobSdk.BlobSASPermissions.parse(permission),
        expiresOn,
      });
    await source.upload(data, data.length);
    const put = async (
      from: string,
      to: string,
      headers: Record<string, string> = {}
    ) => {
      const r = await fetch(to, {
        method: 'PUT',
        headers: {
          'x-ms-version': '2023-11-03',
          'x-ms-copy-source': from,
          'x-ms-blob-type': 'BlockBlob',
          ...headers,
        },
      });
      await r.arrayBuffer();
      return r;
    };
    const from = await signed(source, 'r');
    const to = await signed(destination, 'cw');
    await sample();
    const first = await put(from, to);
    expect(first.status).toBe(201);
    expect((await sample()).fileRead.bytes).toBe(data.length);
    const md5 = first.headers.get('content-md5')!;
    const crc = first.headers.get('x-ms-content-crc64');
    await destination.setHTTPHeaders({ blobContentMD5: Buffer.alloc(16) });
    const local = await signed(destination, 'r');
    const out = b.getBlockBlobClient('clone');
    const clone = await signed(out, 'cw');
    await sample();
    const second = await put(local, clone, { 'x-ms-source-content-md5': md5 });
    expect(second.status).toBe(201);
    expect(second.headers.get('content-md5')).toBe(md5);
    expect(second.headers.get('x-ms-content-crc64')).toBe(crc);
    expect((await sample()).fileRead.bytes).toBe(0);
    expect(
      (
        await put(local, clone, {
          'x-ms-source-content-md5': md5,
          'x-ms-source-range': 'bytes=1-65536',
        })
      ).status
    ).toBe(400);
    await destination.upload('new', 3);
    expect(
      (await put(local, clone, { 'x-ms-source-content-md5': md5 })).status
    ).toBe(400);
    expect(await out.downloadToBuffer()).toEqual(data);
  } finally {
    await server.stop();
    await rm(path, { recursive: true, force: true });
  }
});

test('account versioning settings survive restart independently', async () => {
  const path = await mkdtemp('build/version-config-');
  const names = [account, 'testaccount1', 'prodaccount1'];
  const start = () =>
    startConfiguredServerAt(
      0,
      names.map((n) => n + ':' + key).join(';'),
      // Unix signals terminate Wine without a Windows console interrupt.
      ...(process.env.FASRITE_WINE === '1' ? ['--durability', 'group'] : []),
      '--location',
      path,
      '--accountConfigFilePath',
      names.map((n) => n + ':' + path + '/' + n + '.json').join(',')
    );
  const configure = (name: string, isBlobVersioningEnabled: unknown) =>
    writeFile(
      path + '/' + name + '.json',
      JSON.stringify({ isBlobVersioningEnabled })
    );
  try {
    await Promise.all(names.map((name, i) => configure(name, i !== 0)));
    for (const create of [true, false]) {
      const server = await start();
      try {
        for (const [i, name] of names.entries()) {
          const c = new blobSdk.BlobServiceClient(
            'http://127.0.0.1:' + server.port + '/' + name,
            new blobSdk.StorageSharedKeyCredential(name, key),
            { retryOptions: { maxTries: 1 } }
          ).getContainerClient('config');
          const b = c.getBlockBlobClient('data');
          if (create) {
            await c.create();
            await b.upload('one', 3);
          }
          expect(Boolean((await b.getProperties()).versionId)).toBe(i !== 0);
          expect(Boolean((await b.upload('two', 3)).versionId)).toBe(i !== 0);
        }
      } finally {
        await server.stop();
      }
    }
    await configure(account, 'true');
    await expect(start().then((server) => server.stop())).rejects.toThrow(
      'Server startup failed'
    );
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});

test('inline account flags select versioning per account, defaulting to disabled', async () => {
  const server = await startConfiguredServerAt(
    0,
    account + ':' + key + ';another:' + key,
    '--accountConfigAsJson',
    'DevStoreAccount1:{"extra":{"name":"a,b"}}, ANOTHER:{"isBlobVersioningEnabled":true}'
  );
  try {
    for (const name of [account, 'another']) {
      const c = new blobSdk.BlobServiceClient(
        'http://127.0.0.1:' + server.port + '/' + name,
        new blobSdk.StorageSharedKeyCredential(name, key),
        { retryOptions: { maxTries: 1 } }
      ).getContainerClient('config');
      await c.create();
      const result = await c.getBlockBlobClient('item').upload('v', 1);
      expect(Boolean(result.versionId)).toBe(name === 'another');
    }
  } finally {
    await server.stop();
  }
});

test('the CLI can bypass service API version validation', async () => {
  for (const enabled of [true, false]) {
    const server = await startConfiguredServerAt(
      0,
      undefined,
      ...(enabled ? ['--skipApiVersionCheck'] : [])
    );
    try {
      const response = await fetch(
        'http://127.0.0.1:' + server.port + '/' + account + '?comp=list',
        {
          headers: { 'x-ms-version': 'invalid' },
        }
      );
      expect(response.status).toBe(enabled ? 403 : 400);
    } finally {
      await server.stop();
    }
  }
});

test('reopening a workspace merges account settings without resetting other accounts', async () => {
  const path = await mkdtemp(resolve('build', 'merge-'));
  try {
    const sequence: [string, boolean][] = [
      ['{"isBlobVersioningEnabled":true}', true],
      ['another:{}', true],
      ['', true],
      ['{}', false],
      ['', false],
    ];
    for (const [settings, enabled] of sequence) {
      const s = await startConfiguredServerAt(
        0,
        account + ':' + key + ';another:' + key,
        '--location',
        path,
        ...(settings ? ['--accountConfigAsJson', settings] : [])
      );
      try {
        const c = blobSdk.BlobServiceClient.fromConnectionString(
          connectionString(s.port),
          { retryOptions: { maxTries: 1 } }
        ).getContainerClient('merged');
        if (!(await c.exists())) await c.create();
        const reply = await c.getBlockBlobClient('item').upload('v', 1);
        expect(Boolean(reply.versionId)).toBe(enabled);
      } finally {
        await s.stop();
      }
    }
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});

test('duplicate persisted account names are rejected case-insensitively', async () => {
  const path = await mkdtemp(resolve('build', 'duplicate-'));
  try {
    const file = resolve(path, '__azurite_db_account_models__.json');
    await writeFile(
      file,
      JSON.stringify({ fasriteAccounts: { Account1: true, account1: false } })
    );
    await expect(
      startConfiguredServerAt(0, undefined, '--location', path)
    ).rejects.toThrow('Server startup failed');
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});
