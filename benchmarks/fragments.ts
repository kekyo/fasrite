// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { rejects } from 'node:assert/strict';
import {
  blobSdk,
  connectionString,
} from '../tests/compatibility/adapter/account.ts';
import { compare, populate, clients } from './suite.ts';
import { option } from './results.ts';
import { samplesWithWarmup } from './measure.ts';

const sizes = (process.env.FRAGMENTS ?? '1,128,1024').split(',').map(Number);
const bytes = Number(process.env.BYTES ?? 1048576);
const appendOnly = process.env.APPEND_ONLY === '1';
const appendBytes = option('APPEND_BYTES', 512, 1, 4 << 20);
const targets = option('APPEND_TARGETS', 1, 1, clients);
const snapshot = process.env.SNAPSHOT === '1';
const payload = Buffer.alloc(appendBytes, 66);
const container = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('layout');
if (
  !Number.isSafeInteger(bytes) ||
  bytes < 1024 ||
  sizes.some(
    (n) =>
      !Number.isSafeInteger(n) ||
      n < 1 ||
      n > 50000 ||
      (!appendOnly && bytes % (n * 1024))
  )
)
  throw Error('Use a multiple of 1024 bytes per fragment');
await compare(
  'blob',
  async (port, bench) => {
    const c = container(port);
    await c.create();
    const expected = new Map<string, { count: number; length: number }>();
    for (const n of sizes) {
      if (appendOnly) {
        const initial = Buffer.alloc(1024, 65);
        const blobs = Array.from({ length: targets }, (_, id) =>
          c.getAppendBlobClient('append-' + n + '-' + id)
        );
        const updates = blobs.map(() => 0);
        if (clients % targets)
          throw Error('Split clients evenly between APPEND_TARGETS');
        if (n < 50000 && n + Math.ceil(samplesWithWarmup() / targets) > 50000)
          throw Error('Reduce REQUESTS to stay within the block limit');
        await Promise.all(
          blobs.map(async (b) => {
            await b.create();
            for (let i = 0; i < n; i++)
              await b.appendBlock(initial, initial.length);
            if (snapshot) await b.createSnapshot();
          })
        );
        if (n === 50000) {
          // Keep the expected rejection out of the timed range reads.
          for (const b of blobs)
            await rejects(b.appendBlock(payload, appendBytes), {
              statusCode: 409,
              code: 'BlockCountExceedsLimit',
            });
          await bench('append ' + n + ' end', 512, async (id) => {
            const data = await blobs[id % targets].downloadToBuffer(
              n * 1024 - 512,
              512
            );
            if (!data.equals(initial.subarray(512)))
              throw Error('Unexpected tail');
          });
        } else {
          await bench('append ' + n + ' update', appendBytes, async (id) => {
            const at = id % targets;
            await blobs[at].appendBlock(payload, appendBytes);
            updates[at]++;
          });
        }
        const end = updates.map((delta) => n + delta);
        if (
          n < 50000 &&
          updates.reduce((a, b) => a + b, 0) !== samplesWithWarmup()
        )
          throw Error('Missing append operations');
        console.log(
          JSON.stringify({
            initialBlocks: n,
            targets,
            snapshot,
            appendBytes,
            end,
          })
        );
        for (const [id, count] of end.entries())
          expected.set('append-' + n + '-' + id, {
            count,
            length: n * initial.length + updates[id] * appendBytes,
          });
        for (const [id, blob] of blobs.entries()) {
          const actual = await blob.getProperties();
          if (
            actual.blobCommittedBlockCount !== end[id] ||
            actual.contentLength !==
              n * initial.length + updates[id] * appendBytes
          )
            throw Error('Unexpected append length or count');
        }
        continue;
      }
      const unit = bytes / n;
      const block = c.getBlockBlobClient('block' + n);
      const append = c.getAppendBlobClient('append' + n);
      const page = c.getPageBlobClient('page' + n);
      const ids = Array.from({ length: n }, (_, i) =>
        Buffer.from(String(i).padStart(8, '0')).toString('base64')
      );
      await append.create();
      await page.create(bytes);
      const data = Buffer.alloc(unit, 65);
      await populate(n, async (i) => {
        await block.stageBlock(ids[i], data, unit);
        await page.uploadPages(data.subarray(0, 512), i * unit, 512);
      });
      await block.commitBlockList(ids);
      for (let i = 0; i < n; i++) await append.appendBlock(data, unit);
      for (const [name, b] of [
        ['block', block],
        ['append', append],
        ['page', page],
      ] as const) {
        for (const [label, start, len] of [
          ['first', 0, 512],
          ['mid', bytes / 2, 512],
          ['end', bytes - 512, 512],
          ['full', 0, bytes],
        ] as const) {
          await bench(name + ' ' + n + ' ' + label, len, async () => {
            const reply = await b.download(start, len);
            let total = 0;
            for await (const part of reply.readableStreamBody!)
              total += part.length;
            if (total !== len) throw Error('Truncated range');
          });
        }
      }
      if (snapshot) await append.createSnapshot();
      await bench('append ' + n + ' update', appendBytes, async () => {
        await append.appendBlock(payload, appendBytes);
      });
      await bench('page ' + n + ' update', 512, async (id) => {
        await page.uploadPages(
          data.subarray(0, 512),
          Math.floor((n * id) / clients) * unit,
          512
        );
      });
    }
    return async (restored) => {
      if (appendOnly) {
        const c = container(restored);
        for (const [name, { count, length }] of expected) {
          const b = await c.getAppendBlobClient(name).getProperties();
          if (b.contentLength !== length || b.blobCommittedBlockCount !== count)
            throw Error('Unexpected append length or count');
        }
        return;
      }
      for (const n of sizes) {
        const c = container(restored);
        if (
          (await c.getBlockBlobClient('block' + n).getBlockList('committed'))
            .committedBlocks?.length !== n
        )
          throw Error('Missing blocks');
        if (
          (
            await c
              .getPageBlobClient('page' + n)
              .downloadToBuffer(bytes - 512, 512)
          ).some((x) => x !== 0)
        )
          throw Error('Lost sparse range');
        if (
          (await c.getAppendBlobClient('append' + n).getProperties())
            .contentLength! <= bytes
        )
          throw Error('Missing append');
      }
    };
  },
  true
);
