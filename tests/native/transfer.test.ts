// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { testPath, traceChild } from '../paths.ts';
import { test, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { get } from 'node:http';
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { startServer } from '../server.ts';
import { blobSdk, connectionString } from '../compatibility/adapter/account.ts';

const container = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('parallel');

for (const count of [1, 2, 4, 8])
  test(
    'file PUT and GET keep range order with ' + count + ' buffers',
    async () => {
      const root = await mkdtemp('build/parallel-');
      const server = await startServer(
        '--buffers',
        String(count),
        '--location',
        root
      );
      try {
        const c = container(server.port);
        await c.create();
        const data = randomBytes(1024 * 1024 + 7);
        await Promise.all(
          ['left', 'right'].map(async (name) => {
            const blob = c.getBlockBlobClient(name);
            await blob.upload(data, data.length);
            expect(
              (await blob.downloadToBuffer(65535, 524290)).equals(
                data.subarray(65535, 65535 + 524290)
              )
            ).toBe(true);
            expect((await blob.downloadToBuffer()).equals(data)).toBe(true);
          })
        );
      } finally {
        await server.stop();
        await rm(root, { recursive: true });
      }
    }
  );

// Ported counterparts of tests/blob/apis/blob.test.ts:472 and :514. The
// upstream hooks inspect a Node Readable that the native server does not own.
for (const phase of ['before', 'during'])
  test.skipIf(process.env.FASRITE_WINE === '1')(
    'drains file reads on disconnect ' + phase + ' download',
    async () => {
      const root = await mkdtemp('build/disconnect-');
      const child = spawn(
        testPath('fasrite-test'),
        ['--location', root, '--buffers', '8', '--silent', '--port', '0'],
        {
          env: { ...process.env, FASRITE_TRACE_STREAM: phase },
          stdio: ['pipe', 'pipe', 'inherit'],
        }
      );
      traceChild(child);
      const exited = once(child, 'exit');
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      const next = async () => (await lines.next()).value;
      try {
        const port = Number((await next())?.split(':').pop());
        const c = container(port);
        await c.create();
        const blob = c.getBlockBlobClient('payload');
        const data = randomBytes(4 * 1024 * 1024);
        await blob.upload(data, data.length);
        const url = await blob.generateSasUrl({
          permissions: blobSdk.BlobSASPermissions.parse('r'),
          expiresOn: new Date(Date.now() + 60000),
        });
        const request = get(url);
        request.on('error', () => {});
        const [socket] = await once(request, 'socket');
        expect(await next()).toBe('before');
        if (phase === 'during') expect(await next()).toBe('during');
        const closed = once(socket, 'close');
        socket.resetAndDestroy();
        await closed;
        child.stdin.write('x');
        expect(await next()).toBe('aborted');
        expect(await next()).toBe('drained');
        await blob.delete();
      } finally {
        child.kill();
        await exited;
        await rm(root, { recursive: true });
      }
    }
  );

test('large memory uploads retain only the decoded slices and reuse their original storage', async () => {
  const server = await startServer('--metrics');
  try {
    const c = container(server.port);
    await c.create();
    const blob = c.getBlockBlobClient('shared');
    const sample = async () =>
      await (
        await fetch('http://127.0.0.1:' + server.port + '/__fasrite/metrics')
      ).json();
    const data = randomBytes(4 * 1024 * 1024 + 17);
    await sample();
    await blob.upload(data, data.length);
    const stats = await sample();
    expect(stats.copy.bytes).toBeLessThan(data.length);
    expect(stats.allocations.calls).toBeLessThan(64);
    const id = (await blob.createSnapshot()).snapshot!;
    await blob.upload('replacement', 11);
    const saved = blob.withSnapshot(id);
    expect((await saved.downloadToBuffer()).equals(data)).toBe(true);
    expect(
      (await saved.downloadToBuffer(12345, 654321)).equals(
        data.subarray(12345, 666666)
      )
    ).toBe(true);
  } finally {
    await server.stop();
  }
});

for (const mode of ['file', 'memory']) {
  test(
    mode + ' keeps a slow range pinned across overwrite and deletion',
    async () => {
      const root = await mkdtemp('build/pinned-');
      const server = await startServer(
        '--metrics',
        ...(mode === 'file' ? ['--location', root] : [])
      );
      const sample = async () =>
        (
          await fetch('http://127.0.0.1:' + server.port + '/__fasrite/metrics')
        ).json();
      try {
        const c = container(server.port);
        await c.create();
        const b = c.getBlockBlobClient('large');
        const data = randomBytes(8 * 1024 * 1024 + 137);
        await b.upload(data, data.length);
        await sample();
        const reply = await b.download(111, data.length - 121);
        const chunks: Buffer[] = [];
        await b.upload('other', 5);
        await b.delete();
        await c
          .getBlockBlobClient('reuse')
          .upload(Buffer.alloc(data.length), data.length);
        for await (const chunk of reply.readableStreamBody!)
          chunks.push(Buffer.from(chunk));
        expect(Buffer.concat(chunks).equals(data.subarray(111, -10))).toBe(
          true
        );
        const stats = await sample();
        if (mode === 'file') {
          expect(stats.fileRead.bytes).toBe(data.length - 121);
          expect(stats.fileRead.calls).toBeLessThan(64);
        } else if (process.env.FASRITE_WINE !== '1')
          expect(stats.gather.calls).toBeGreaterThan(0);
      } finally {
        await server.stop();
        await rm(root, { recursive: true, force: true });
      }
    }
  );
}

test('short reads seek to the selected extents and pin only that version across page changes', async () => {
  const s = await startServer('--metrics');
  try {
    const c = container(s.port);
    await c.create();
    const b = c.getPageBlobClient('many');
    await b.create(96 * 1024);
    await Promise.all(
      Array.from(
        { length: 96 },
        async (_, i) =>
          await b.uploadPages(Buffer.alloc(512, i + 1), i * 1024, 512)
      )
    );
    const old = await b.createSnapshot();
    await b.clearPages(94 * 1024, 1024);
    await b.uploadPages(Buffer.alloc(1024, 19), 95 * 1024, 1024);
    const sample = async () =>
      (await fetch('http://127.0.0.1:' + s.port + '/__fasrite/metrics')).json();
    await sample();
    const expected = Buffer.concat([
      Buffer.alloc(512, 95),
      Buffer.alloc(512),
      Buffer.alloc(512, 96),
      Buffer.alloc(512),
    ]);
    expect(
      (
        await b.withSnapshot(old.snapshot!).downloadToBuffer(94 * 1024, 2048)
      ).equals(expected)
    ).toBe(true);
    expect((await sample()).extentScan.calls).toBe(4);
    expect(
      (await b.downloadToBuffer(94 * 1024, 2048)).equals(
        Buffer.concat([Buffer.alloc(1024), Buffer.alloc(1024, 19)])
      )
    ).toBe(true);
  } finally {
    await s.stop();
  }
});

test.skipIf(process.env.FASRITE_WINE === '1')(
  'default digest workers preserve order and release each upload before restart',
  async () => {
    const root = await mkdtemp('build/workers-');
    let s = await startServer('--metrics', '--location', root);
    try {
      const c = container(s.port);
      await c.create();
      const inputs = Array.from({ length: 8 }, (_, i) =>
        randomBytes(1024 * 1024 + i)
      );
      await Promise.all(
        inputs.map((body, i) =>
          c.getBlockBlobClient('blob' + i).upload(body, body.length)
        )
      );
      const sample = async () =>
        (
          await fetch('http://127.0.0.1:' + s.port + '/__fasrite/metrics')
        ).json();
      const stats = await sample();
      expect(stats.hashHandoff.calls).toBeGreaterThan(0);
      expect(stats.hashJobs.peak).toBeGreaterThan(0);
      expect(stats.hashJobs.peak).toBeLessThanOrEqual(4);
      expect(stats.hashJobs.active).toBe(0);
      expect(stats.md5.bytes).toBe(inputs.reduce((n, b) => n + b.length, 0));
      const blob = c.getBlockBlobClient('blob0');
      const url = await blob.generateSasUrl({
        permissions: blobSdk.BlobSASPermissions.parse('w'),
        expiresOn: new Date(Date.now() + 60000),
      });
      const r = await fetch(url, {
        method: 'PUT',
        headers: {
          'x-ms-version': '2023-11-03',
          'x-ms-blob-type': 'BlockBlob',
          'x-ms-content-crc64': 'AAAAAAAAAAA=',
        },
        body: inputs[1],
      });
      await r.arrayBuffer();
      expect(r.headers.get('x-ms-error-code')).toBe('Crc64Mismatch');
      expect((await sample()).hashJobs.active).toBe(0);
      await s.stop();
      s = await startServer(
        '--metrics',
        '--location',
        root,
        '--hash-workers',
        '0'
      );
      const recovered = container(s.port);
      await Promise.all(
        inputs.map(async (body, i) => {
          const target = recovered.getBlockBlobClient('blob' + i);
          expect((await target.downloadToBuffer()).equals(body)).toBe(true);
          expect(
            Buffer.from((await target.getProperties()).contentMD5 ?? []).equals(
              createHash('md5').update(body).digest()
            )
          ).toBe(true);
        })
      );
      await recovered
        .getBlockBlobClient('inline')
        .upload(inputs[0], inputs[0].length);
      expect((await sample()).hashHandoff.calls).toBe(0);
    } finally {
      await s.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
);

test('file GET combines adjacent slices and never reads across unrelated data', async () => {
  const root = await mkdtemp('build/gaps-');
  const s = await startServer(
    '--location',
    root,
    '--buffers',
    '4',
    '--metrics'
  );
  try {
    const c = container(s.port);
    await c.create();
    const sample = async () =>
      (await fetch('http://127.0.0.1:' + s.port + '/__fasrite/metrics')).json();
    const blob = c.getAppendBlobClient('segments');
    const gap = c.getAppendBlobClient('other');
    await blob.create();
    await gap.create();
    const parts: Buffer[] = [];
    for (let i = 0; i < 36; ++i) {
      const bytes = Buffer.alloc(4096, i);
      await blob.appendBlock(bytes, bytes.length);
      parts.push(bytes);
      if (i % 4 === 3) await gap.appendBlock(bytes, bytes.length);
    }
    const content = Buffer.concat(parts);
    await sample();
    const actual = await blob.downloadToBuffer(123, content.length - 234);
    const { fileRead } = await sample();
    expect(actual.equals(content.subarray(123, -111))).toBe(true);
    expect(fileRead.bytes).toBe(actual.length);
    expect(fileRead.calls).toBeLessThan(parts.length);
  } finally {
    await s.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('a queued GET still returns its original bytes after the file range is reused', async () => {
  const root = await mkdtemp('build/queued-');
  const server = await startServer('--location', root);
  try {
    const c = container(server.port);
    await c.create();
    const first = c.getBlockBlobClient('first');
    // Small enough to fit in the socket's send queue. Delay consuming the
    // response until a new Blob has had a chance to reuse the freed extent.
    const original = Buffer.alloc(1 << 20, 65);
    await first.upload(original, original.length);
    const response = await first.download(0, undefined, {
      maxRetryRequests: 0,
    });
    await first.delete();
    const replacement = Buffer.alloc(original.length, 66);
    await c
      .getBlockBlobClient('replacement')
      .upload(replacement, replacement.length);
    const chunks: Buffer[] = [];
    for await (const data of response.readableStreamBody!)
      chunks.push(Buffer.from(data));
    expect(Buffer.concat(chunks).equals(original)).toBe(true);
  } finally {
    await server.stop();
    await rm(root, { recursive: true, force: true });
  }
});
