// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { testPath } from '../paths.ts';
import { expect, test } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { startServer } from '../server.ts';
import {
  blobSdk,
  connectionString,
  queues,
} from '../compatibility/adapter/account.ts';

const sample = async (port: number) =>
  (await fetch('http://127.0.0.1:' + port + '/__fasrite/metrics')).json();
const container = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('durable');

test('only newly written extents need syncing before a durable snapshot', async () => {
  const root = await mkdtemp('build/durable-');
  const start = async () =>
    startServer('--location', root, '--durability', 'group', '--metrics');
  let server = await start();
  try {
    const c = container(server.port);
    await c.create();
    const blob = c.getBlockBlobClient('foo');
    const first = 'first'.repeat(1024),
      next = 'next'.repeat(1024);
    await blob.upload(first, first.length);
    expect(await sample(server.port)).toMatchObject({ dataSync: { calls: 1 } });
    await blob.setMetadata({ color: 'red' });
    const id = (await blob.createSnapshot()).snapshot!;
    expect(await sample(server.port)).toMatchObject({
      dataSync: { calls: 0 },
      journalSync: { calls: 2 },
    });
    await blob.upload(next, next.length);
    expect(await sample(server.port)).toMatchObject({ dataSync: { calls: 1 } });
    await server.stop();
    server = await start();
    const saved = container(server.port).getBlockBlobClient('foo');
    expect((await saved.downloadToBuffer()).toString()).toBe(next);
    expect((await saved.withSnapshot(id).downloadToBuffer()).toString()).toBe(
      first
    );
    await saved.setMetadata({ color: 'blue' });
    expect(await sample(server.port)).toMatchObject({
      dataSync: { calls: 0 },
      journalSync: { calls: 1 },
    });
  } finally {
    await server.stop();
    await rm(root, { recursive: true });
  }
});

test('durable receipt updates sync the journal once and preserve visibility on restart', async () => {
  const root = await mkdtemp('build/durable-');
  const start = async () =>
    startServer(
      '--service',
      'queue',
      '--location',
      root,
      '--durability',
      'group',
      '--metrics'
    );
  let server = await start();
  try {
    const q = queues(server.port).getQueueClient('receipt');
    await q.create();
    await sample(server.port);
    await q.sendMessage('one');
    expect(await sample(server.port)).toMatchObject({
      dataSync: { calls: 0 },
      journalSync: { calls: 1 },
    });
    const [item] = (await q.receiveMessages()).receivedMessageItems;
    expect(await sample(server.port)).toMatchObject({
      dataSync: { calls: 0 },
      journalSync: { calls: 1 },
    });
    await server.stop();
    server = await start();
    const restored = queues(server.port).getQueueClient('receipt');
    expect((await restored.peekMessages()).peekedMessageItems).toHaveLength(0);
    const updated = await restored.updateMessage(
      item.messageId,
      item.popReceipt,
      'x'.repeat(1024),
      0
    );
    expect(await sample(server.port)).toMatchObject({
      dataSync: { calls: 0 },
      journalSync: { calls: 1 },
    });
    expect(
      (await restored.peekMessages()).peekedMessageItems[0].messageText
    ).toBe('x'.repeat(1024));
    const changed = await restored.updateMessage(
      item.messageId,
      updated.popReceipt!,
      'x'.repeat(1025),
      0
    );
    expect(await sample(server.port)).toMatchObject({
      dataSync: { calls: 1 },
      journalSync: { calls: 1 },
    });
    await restored.deleteMessage(item.messageId, changed.popReceipt!);
  } finally {
    await server.stop();
    await rm(root, { recursive: true });
  }
});

test.skipIf(process.env.FASRITE_WINE === '1')(
  'failed startup preserves the last acknowledged state',
  async () => {
    const root = await mkdtemp('build/start-failure-');
    const start = async () =>
      await startServer('--location', root, '--durability', 'group');
    let server = await start();
    try {
      const c = container(server.port);
      await c.create();
      await c.getBlockBlobClient('saved').upload('prior', 5);
      await server.stop();
      process.env.FASRITE_BINARY = testPath('fasrite-test');
      process.env.FASRITE_FAIL_AT = 'startup';
      try {
        await expect(
          start().then(async (child) => {
            await child.stop();
          })
        ).rejects.toThrow('Server startup failed');
      } finally {
        delete process.env.FASRITE_BINARY;
        delete process.env.FASRITE_FAIL_AT;
      }
      server = await start();
      expect(
        (
          await container(server.port)
            .getBlockBlobClient('saved')
            .downloadToBuffer()
        ).toString()
      ).toBe('prior');
    } finally {
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
);

for (const durability of ['strict', 'group'])
  for (const point of ['write', 'data-sync', 'journal-write', 'journal-sync'])
    test.skipIf(process.env.FASRITE_WINE === '1')(
      durability + ' failed ' + point + ' never acknowledges a partial upload',
      async () => {
        const root = await mkdtemp('build/failure-');
        const start = async () =>
          startServer('--location', root, '--durability', durability);
        let server = await start();
        try {
          const c = container(server.port);
          await c.create();
          await c.getBlockBlobClient('object').upload('prior', 5);
          await server.stop();
          process.env.FASRITE_BINARY = testPath('fasrite-test');
          process.env.FASRITE_FAIL_AT = point;
          try {
            server = await start();
          } finally {
            delete process.env.FASRITE_FAIL_AT;
            delete process.env.FASRITE_BINARY;
          }
          const blob = container(server.port).getBlockBlobClient('object');
          const changed = 'changed'.repeat(
            point.startsWith('journal') ? 1 : 8192
          );
          await expect(
            blob.upload(changed, changed.length)
          ).rejects.toMatchObject({
            statusCode: 500,
          });
          expect((await blob.downloadToBuffer()).toString()).toBe('prior');
          await server.stop();
          server = await start();
          const body = await container(server.port)
            .getBlockBlobClient('object')
            .downloadToBuffer();
          // The write may survive a reported sync failure, but it must be whole.
          expect(
            point === 'journal-sync' ? ['prior', changed] : ['prior']
          ).toContain(body.toString());
        } finally {
          await server.stop();
          await rm(root, { recursive: true });
        }
      }
    );

for (const service of ['blob', 'queue']) {
  test(
    service + ' refuses corrupt metadata and reopens the restored journal',
    async () => {
      const root = await mkdtemp('build/recovery-');
      const start = () =>
        startServer(
          '--service',
          service,
          '--location',
          root,
          '--durability',
          'group'
        );
      let server = await start();
      const journal = root + '/' + service + '/metadata.journal';
      try {
        if (service === 'blob') {
          const client = container(server.port);
          await client.create();
          await client.getBlockBlobClient('saved').upload('prior', 5);
        } else {
          const client = queues(server.port).getQueueClient('saved');
          await client.create();
          await client.sendMessage('prior');
        }
        await server.stop();
        const data = await readFile(journal);
        const corrupt = Buffer.from(data);
        corrupt[corrupt.length - 10] ^= 1;
        await writeFile(journal, corrupt);
        await expect(start().then((s) => s.stop())).rejects.toThrow(
          'Server startup failed'
        );
        expect((await readFile(journal)).equals(corrupt)).toBe(true);
        await writeFile(journal, data);
        server = await start();
        if (service === 'blob')
          expect(
            (
              await container(server.port)
                .getBlockBlobClient('saved')
                .downloadToBuffer()
            ).toString()
          ).toBe('prior');
        else
          expect(
            (await queues(server.port).getQueueClient('saved').peekMessages())
              .peekedMessageItems[0].messageText
          ).toBe('prior');
      } finally {
        await server.stop();
        await rm(root, { recursive: true, force: true });
      }
    }
  );
}

test.skipIf(process.env.FASRITE_WINE === '1')(
  'unexpected Queue write errors return a sanitized service error',
  async () => {
    const root = await mkdtemp('build/queue-error-');
    const start = () =>
      startServer(
        '--service',
        'queue',
        '--location',
        root,
        '--durability',
        'group'
      );
    let server = await start();
    try {
      await queues(server.port).getQueueClient('saved').create();
      await server.stop();
      process.env.FASRITE_BINARY = testPath('fasrite-test');
      process.env.FASRITE_FAIL_AT = 'journal-write';
      try {
        server = await start();
      } finally {
        delete process.env.FASRITE_BINARY;
        delete process.env.FASRITE_FAIL_AT;
      }
      await expect(
        queues(server.port).getQueueClient('saved').sendMessage('hello')
      ).rejects.toMatchObject({ statusCode: 500, code: 'InternalError' });
    } finally {
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
);

for (const durability of ['strict', 'group']) {
  test(
    durability + ' embeds at most 1 KiB and preserves versions across restart',
    async () => {
      const root = await mkdtemp('build/embedded-');
      const start = () =>
        startServer(
          '--location',
          root,
          '--durability',
          durability,
          '--metrics',
          '--versioning'
        );
      let server = await start();
      try {
        const c = container(server.port);
        await c.create();
        const b = c.getBlockBlobClient('mixed');
        await sample(server.port);
        const saved = [];
        for (const size of [0, 1023, 1024, 1025]) {
          const body = Buffer.alloc(size, size % 251);
          const upload = await b.upload(body, size);
          saved.push({ body, version: upload.versionId! });
          expect(await sample(server.port)).toMatchObject({
            dataSync: { calls: size > 1024 ? 1 : 0 },
            journalSync: { calls: 1 },
          });
        }
        const copy = c.getBlockBlobClient('copied');
        await copy.syncCopyFromURL(b.withVersion(saved[2].version).url);
        const snapshot = (await copy.createSnapshot()).snapshot!;
        await copy.upload('new', 3);
        await server.stop();
        server = await start();
        const restored = container(server.port);
        for (const { version, body } of saved) {
          const data = await restored
            .getBlockBlobClient('mixed')
            .withVersion(version)
            .downloadToBuffer();
          expect(data.equals(body)).toBe(true);
        }
        const data = await restored
          .getBlockBlobClient('copied')
          .withSnapshot(snapshot)
          .downloadToBuffer();
        expect(data.equals(saved[2].body)).toBe(true);
      } finally {
        await server.stop();
        await rm(root, { recursive: true, force: true });
      }
    }
  );
  test(
    durability +
      ' spills chunked bodies in order only after crossing the limit',
    async () => {
      const root = await mkdtemp('build/chunked-');
      const server = await startServer(
        '--location',
        root,
        '--durability',
        durability,
        '--buffers',
        '1',
        '--metrics'
      );
      try {
        const c = container(server.port);
        await c.create();
        const b = c.getBlockBlobClient('chunks');
        const url = await b.generateSasUrl({
          permissions: blobSdk.BlobSASPermissions.parse('cw'),
          expiresOn: new Date(Date.now() + 60000),
        });
        await sample(server.port);
        for (const last of [24, 25, 4096]) {
          const chunks = ['a'.repeat(500), 'b'.repeat(500), 'c'.repeat(last)];
          const body = new ReadableStream({
            start(control) {
              for (const chunk of chunks) control.enqueue(Buffer.from(chunk));
              control.close();
            },
          });
          const options = {
            method: 'PUT',
            duplex: 'half',
            headers: { 'x-ms-blob-type': 'BlockBlob' },
            body,
          };
          const response = await fetch(url, options);
          expect(response.status).toBe(201);
          expect((await b.downloadToBuffer()).toString()).toBe(chunks.join(''));
          expect(await sample(server.port)).toMatchObject({
            dataSync: { calls: last > 24 ? 1 : 0 },
            journalSync: { calls: 1 },
          });
        }
      } finally {
        await server.stop();
        await rm(root, { recursive: true, force: true });
      }
    }
  );
}

test('metadata deltas preserve inline data, removed keys and empty values across recovery', async () => {
  const root = await mkdtemp('build/wal-');
  const start = async () =>
    startServer('--metrics', '--location', root, '--durability', 'group');
  let s = await start();
  try {
    const c = container(s.port);
    await c.create();
    const b = c.getBlockBlobClient('item');
    const data = 'q'.repeat(1024);
    await b.upload(data, data.length, { metadata: { old: 'old' } });
    await sample(s.port);
    // The SDK's metadata dictionary may omit empty values. Check the
    // distinction between an empty header and a removed one on the wire.
    const signed = async (blob: typeof b) =>
      await blob.generateSasUrl({
        permissions: blobSdk.BlobSASPermissions.parse('rw'),
        expiresOn: new Date(Date.now() + 60000),
      });
    const updated = await fetch((await signed(b)) + '&comp=metadata', {
      method: 'PUT',
      headers: { 'x-ms-meta-new': 'saved', 'x-ms-meta-empty': '' },
    });
    expect(updated.status).toBe(200);
    const stats = await sample(s.port);
    expect(stats.metadataWrite.bytes).toBeLessThan(data.length);
    expect(stats.journalCrc.calls).toBe(1);
    expect(stats.journalCrc.bytes).toBe(stats.metadataWrite.bytes - 8);
    await s.stop();
    s = await start();
    const saved = container(s.port).getBlockBlobClient('item');
    expect((await saved.downloadToBuffer()).toString()).toBe(data);
    const result = await fetch(await signed(saved), { method: 'HEAD' });
    expect(result.headers.get('x-ms-meta-new')).toBe('saved');
    expect(result.headers.get('x-ms-meta-empty')).toBe('');
    expect(result.headers.has('x-ms-meta-old')).toBe(false);
    await saved.delete();
    await saved.upload('recreated', 9);
    await saved.setMetadata({ changed: 'true' });
    await s.stop();
    s = await start();
    const next = container(s.port).getBlockBlobClient('item');
    expect((await next.downloadToBuffer()).toString()).toBe('recreated');
    expect((await next.getProperties()).metadata).toEqual({ changed: 'true' });
  } finally {
    await s.stop();
    await rm(root, { recursive: true });
  }
});

test('the receipt WAL records visibility and count without the inline message', async () => {
  const root = await mkdtemp('build/wal-');
  const start = async () =>
    startServer(
      '--metrics',
      '--location',
      root,
      '--durability',
      'group',
      '--service',
      'queue'
    );
  let s = await start();
  try {
    const q = queues(s.port).getQueueClient('receipts');
    await q.create();
    const text = 't'.repeat(1024);
    await q.sendMessage(text);
    await sample(s.port);
    const [message] = (await q.receiveMessages({ visibilityTimeout: 1000 }))
      .receivedMessageItems;
    expect((await sample(s.port)).metadataWrite.bytes).toBeLessThan(
      text.length
    );
    await s.stop();
    s = await start();
    const restored = queues(s.port).getQueueClient('receipts');
    await restored.updateMessage(
      message.messageId,
      message.popReceipt,
      undefined,
      0
    );
    const [again] = (await restored.receiveMessages()).receivedMessageItems;
    expect(again.messageText).toBe(text);
    expect(again.dequeueCount).toBe(2);
  } finally {
    await s.stop();
    await rm(root, { recursive: true });
  }
});

test('an expired break deadline is removed by a later infinite lease after WAL replay', async () => {
  const root = await mkdtemp('build/lease-');
  const start = () => startServer('--location', root, '--durability', 'group');
  let s = await start();
  try {
    const c = container(s.port);
    await c.create();
    const b = c.getBlockBlobClient('leased');
    await b.upload('data', 4);
    const lease = b.getBlobLeaseClient();
    await lease.acquireLease(-1);
    await lease.breakLease(1);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect((await b.getProperties()).leaseState).toBe('broken');
    await b.getBlobLeaseClient().acquireLease(-1);
    await s.stop();
    s = await start();
    const restored = container(s.port).getBlockBlobClient('leased');
    expect((await restored.getProperties()).leaseState).toBe('leased');
  } finally {
    await s.stop();
    await rm(root, { recursive: true });
  }
});

test('append patches retain the committed prefix and new properties after restart', async () => {
  const root = await mkdtemp('build/append-patch-');
  const start = () =>
    startServer('--location', root, '--metrics', '--durability', 'group');
  let s = await start();
  try {
    const c = container(s.port);
    await c.create();
    const b = c.getAppendBlobClient('values');
    await b.create();
    const prefix = Buffer.alloc(4096, 77);
    await b.appendBlock(prefix, prefix.length);
    await sample(s.port);
    const replies = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const data = Buffer.alloc(2048, i);
        const r = await b.appendBlock(data, data.length);
        return { offset: Number(r.blobAppendOffset), data, etag: r.etag };
      })
    );
    const stats = await sample(s.port);
    const ordered = replies.sort((a, b) => a.offset - b.offset);
    await s.stop();
    s = await start();
    const saved = container(s.port).getAppendBlobClient('values');
    expect(
      (await saved.downloadToBuffer()).equals(
        Buffer.concat([prefix, ...ordered.map((r) => r.data)])
      )
    ).toBe(true);
    expect(await saved.getProperties()).toMatchObject({
      blobCommittedBlockCount: 13,
      etag: ordered.at(-1)!.etag,
    });
    expect(stats.journalDelta.calls).toBe(12);
    expect(stats.journalCompared.calls).toBe(0);
  } finally {
    await s.stop();
    await rm(root, { recursive: true, force: true });
  }
});
