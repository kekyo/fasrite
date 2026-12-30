import { test, expect } from 'vitest';
import { launchServer, startConfiguredServerAt } from '../server.ts';
import { mkdtemp, rm } from 'node:fs/promises';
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
