// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { startReference } from './reference.ts';
import { startServer } from '../server.ts';
import {
  account,
  blobSdk,
  connectionString,
  queues,
  tableClient,
} from '../compatibility/adapter/account.ts';

const compare = async (
  service: 'blob' | 'queue' | 'table',
  run: (port: number) => Promise<unknown>
) => {
  const results = [];
  for (const reference of [true, false]) {
    const path = await mkdtemp(resolve('build', 'compare-'));
    try {
      const server = reference
        ? await startReference(path, false, service)
        : await startServer(
            ...(service === 'blob' ? [] : ['--service', service])
          );
      try {
        results.push(await run(server.port));
      } finally {
        await server.stop();
      }
    } finally {
      await rm(path, { recursive: true });
    }
  }
  expect(results[1]).toEqual(results[0]);
};

const rejectedRequest = async (request: Promise<unknown>) => {
  try {
    await request;
  } catch (error) {
    const response = error as { statusCode: number; code: string };
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    return [response.statusCode, response.code];
  }
  throw new Error('Expected the service to reject the request');
};

test('Blob range bytes, headers, and error code match the reference', async () => {
  await compare('blob', async (port) => {
    const client = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(port)
    ).getContainerClient('differential');
    await client.create();
    const blob = client.getBlockBlobClient('dir/a');
    await blob.upload('abcdef', 6);
    const reply = await blob.download(1, 3);
    const parts = [];
    for await (const part of reply.readableStreamBody!)
      parts.push(Buffer.from(part));
    expect(reply.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(reply.date).toBeInstanceOf(Date);
    await blob.delete();
    const error = await rejectedRequest(blob.download());
    return [
      reply._response.status,
      reply.contentRange,
      reply.contentLength,
      reply.blobType,
      Buffer.concat(parts).toString(),
      error,
    ];
  });
});

test('Queue peek, receive and stale receipt match the reference', async () => {
  await compare('queue', async (port) => {
    const queue = queues(port).getQueueClient('differential');
    await queue.create();
    const posted = await queue.sendMessage('A<&>');
    const peek = (await queue.peekMessages()).peekedMessageItems[0];
    const received = (await queue.receiveMessages()).receivedMessageItems[0];
    const failure = await rejectedRequest(
      queue.deleteMessage(received.messageId, 'invalid')
    );
    await queue.deleteMessage(received.messageId, received.popReceipt);
    return [
      posted.messageId === peek.messageId,
      peek.messageText,
      peek.dequeueCount,
      received.dequeueCount,
      received.messageText,
      failure,
      (await queue.getProperties()).approximateMessagesCount,
    ];
  });
});

test('Table query, typed values and failed change sets match the reference', async () => {
  await compare('table', async (port) => {
    const table = tableClient(port, 'Differential');
    await table.createTable();
    const row = {
      partitionKey: 'abc',
      rowKey: 'def',
      Amount: 40,
      valid: true,
      Name: '日本語',
    };
    await table.createEntity(row);
    const failure = await rejectedRequest(
      table.submitTransaction([
        ['create', { ...row, rowKey: 'a' }],
        ['create', row],
      ])
    );
    const data = [];
    for await (const item of table.listEntities({
      queryOptions: { filter: "PartitionKey eq 'abc' and Amount gt 10" },
    }))
      data.push([item.rowKey, item.Amount, item.valid, item.Name]);
    return [failure, data];
  });
});

test('operation-specific transactional checksum headers match Azurite', async () => {
  await compare('blob', async (port) => {
    const container = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(port),
      { retryOptions: { maxTries: 1 } }
    ).getContainerClient('digests');
    await container.create();
    const block = container.getBlockBlobClient('block');
    const data = '123456789';
    const md5 = Buffer.from('JfnnlDI7RTiF9RgfG2JNCw==', 'base64');
    const checks = (reply: {
      _response: { headers: { get(name: string): string | undefined } };
    }) =>
      ['content-md5', 'x-ms-content-crc64'].map((name) =>
        reply._response.headers.get(name)
      );
    const append = container.getAppendBlobClient('append');
    const page = container.getPageBlobClient('page');
    await append.create();
    await page.create(512);
    return [
      checks(await block.upload('', 0)),
      checks(await block.upload(data, 9)),
      checks(await block.getProperties()),
      checks(await block.stageBlock('MQ==', data, 9)),
      checks(
        await block.stageBlock('Mg==', data, 9, {
          transactionalContentMD5: md5,
        })
      ),
      checks(await append.appendBlock(data, 9)),
      checks(
        await append.appendBlock(data, 9, { transactionalContentMD5: md5 })
      ),
      checks(await page.uploadPages(Buffer.alloc(512), 0, 512)),
      checks(await page.clearPages(0, 512)),
      (await block.downloadToBuffer()).toString(),
    ];
  });
});

test('Put Blob From URL checks all digest shapes but compares the highest priority MD5', async () => {
  await compare('blob', async (port) => {
    const c = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(port)
    ).getContainerClient('copydigests');
    await c.create();
    const source = c.getBlockBlobClient('source');
    const target = c.getBlockBlobClient('target');
    await source.upload('123456789', 9);
    const expiresOn = new Date(Date.now() + 60000);
    const from = await source.generateSasUrl({
      permissions: blobSdk.BlobSASPermissions.parse('r'),
      expiresOn,
    });
    const to = await target.generateSasUrl({
      permissions: blobSdk.BlobSASPermissions.parse('cw'),
      expiresOn,
    });
    const md5 = 'JfnnlDI7RTiF9RgfG2JNCw==';
    const other = 'AAAAAAAAAAAAAAAAAAAAAA==';
    const put = async (headers: Record<string, string>, block = false) => {
      const response = await fetch(
        block ? to + '&comp=block&blockid=MQ%3D%3D' : to,
        {
          method: 'PUT',
          headers: {
            'x-ms-version': '2023-11-03',
            ...(block ? {} : { 'x-ms-blob-type': 'BlockBlob' }),
            'x-ms-copy-source': from,
            ...headers,
          },
        }
      );
      await response.arrayBuffer();
      return [
        response.status,
        response.headers.get('x-ms-error-code'),
        response.headers.get('content-md5'),
        response.headers.get('x-ms-content-crc64'),
      ];
    };
    const first = await put({});
    const stored = async () =>
      Buffer.from((await target.getProperties()).contentMD5 ?? []).toString(
        'base64'
      );
    await source.upload('different', 9);
    const rejected = await put({ 'x-ms-source-content-md5': md5 });
    const preserved = [
      (await target.downloadToBuffer()).toString(),
      await stored(),
    ];
    await source.upload('123456789', 9);
    return [
      first,
      rejected,
      preserved,
      await put({ 'x-ms-source-content-md5': md5, 'content-md5': other }),
      await put({ 'x-ms-source-content-md5': other, 'content-md5': md5 }),
      await put({ 'x-ms-source-content-md5': md5, 'content-md5': 'YQ==' }),
      await put({ 'x-ms-blob-content-md5': md5, 'content-md5': 'YQ==' }),
      await put({ 'x-ms-content-crc64': 'AAAAAAAAAAAA' }),
      await put({ 'x-ms-source-content-crc64': 'AAAAAAAAAAA=' }),
      await put({ 'content-md5': other }, true),
      await put({ 'x-ms-source-content-md5': md5 }, true),
      await put({ 'x-ms-source-content-crc64': 'AAAAAAAAAAAA' }, true),
      await put({
        'x-ms-copy-source': from.replace('/source?', '/missing?'),
        'x-ms-source-content-md5': 'YQ==',
      }),
      (await target.downloadToBuffer()).toString(),
    ];
  });
});

test('flat listing exposes staged blocks on request and decodes plus as space with a container SAS', async () => {
  await compare('blob', async (port) => {
    const c = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(port)
    ).getContainerClient('staged');
    await c.create();
    await c.getBlockBlobClient('staged').stageBlock('MQ==', 'abc', 3);
    const listed = [];
    for (const includeUncommitedBlobs of [false, true]) {
      const names = [];
      for await (const b of c.listBlobsFlat({ includeUncommitedBlobs }))
        names.push(b.name);
      listed.push(names);
    }
    await c.getBlockBlobClient('block blob/a').upload('', 0);
    await c.getBlockBlobClient('block+blob/b').upload('', 0);
    // A SAS lets us supply the original query bytes without SDK normalization.
    const sas = await c.generateSasUrl({
      permissions: blobSdk.ContainerSASPermissions.parse('l'),
      expiresOn: new Date(Date.now() + 60000),
    });
    const response = await fetch(
      sas + '&restype=container&comp=list&prefix=block+blob'
    );
    const body = await response.text();
    const result = {
      listed,
      status: response.status,
      names: Array.from(body.matchAll(/<Name>(.*?)<\/Name>/g), (m) => m[1]),
    };
    expect(result).toEqual({
      listed: [[], ['staged']],
      status: 200,
      names: ['block blob/a'],
    });
    return result;
  });
});

test('Table rejects bearer credentials over plain HTTP without SDK transport checks', async () => {
  await compare('table', async (port) => {
    const response = await fetch(
      'http://127.0.0.1:' + port + '/' + account + '/Tables',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer emulator',
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'x-ms-version': '2019-02-02',
        },
        body: JSON.stringify({ TableName: 'PlainHTTP' }),
      }
    );
    await response.arrayBuffer();
    expect(response.status).toBe(403);
    return response.status;
  });
});
