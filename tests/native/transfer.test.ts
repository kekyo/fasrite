import { test, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { get } from 'node:http';
import { createInterface } from 'node:readline';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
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
        'build/fasrite-test',
        ['--location', root, '--buffers', '8', '--port', '0'],
        {
          env: { ...process.env, FASRITE_TRACE_STREAM: phase },
          stdio: ['pipe', 'pipe', 'inherit'],
        }
      );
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
