// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import {
  blobSdk,
  connectionString,
} from '../tests/compatibility/adapter/account.ts';
import { compare, populate, clients } from './suite.ts';

const sizes = (process.env.FRAGMENTS ?? '1,128,1024').split(',').map(Number);
const bytes = Number(process.env.BYTES ?? 1048576);
const container = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('layout');
if (
  !Number.isSafeInteger(bytes) ||
  bytes < 1024 ||
  sizes.some(
    (n) => !Number.isSafeInteger(n) || n < 1 || n > 50000 || bytes % (n * 1024)
  )
)
  throw Error('Use a multiple of 1024 bytes per fragment');
await compare(
  'blob',
  async (port, bench) => {
    const c = container(port);
    await c.create();
    for (const n of sizes) {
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
      await bench('append ' + n + ' update', 512, async () => {
        await append.appendBlock(data.subarray(0, 512), 512);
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
