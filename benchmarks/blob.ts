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
import { samplesWithWarmup } from './measure.ts';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';

const containerAt = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('benchmark');
const sizes = (process.env.SIZES ?? '0,1024,65536').split(',').map(Number);

await compare(
  'blob',
  async (port, bench) => {
    const container = containerAt(port);
    await container.create();
    const client = (id: number) => container.getBlockBlobClient('blob-' + id);
    const download = async (id: number, bytes: number, range: boolean) => {
      const reply = await client(id).download(0, range ? bytes : undefined);
      let size = 0;
      for await (const data of reply.readableStreamBody!) size += data.length;
      if (size !== bytes || (range && reply._response.status !== 206))
        throw new Error('Unexpected download response');
    };
    for (const bytes of sizes) {
      const body = Buffer.alloc(bytes, 97);
      await bench('PUT', bytes, async (id) => {
        await client(id).upload(body, bytes);
      });
      await bench('GET', bytes, async (id) => download(id, bytes, false));
      if (process.env.CHECKSUMS === '1') {
        // Prepare both the signatures and the independent reference CRC outside
        // the timed loop. Use the same SAS and HTTP client for the two samples.
        const { getCRC64FromStream } = createRequire(import.meta.url)(
          '../deps/azurite/dist/src/common/utils/utils.js'
        );
        const crc = Buffer.from(
          await getCRC64FromStream(Readable.from([body]))
        ).toString('base64');
        const urls = await Promise.all(
          Array.from({ length: clients }, (_, i) =>
            client(i).generateSasUrl({
              permissions: blobSdk.BlobSASPermissions.parse('w'),
              expiresOn: new Date(Date.now() + 3600000),
            })
          )
        );
        for (const validate of [false, true]) {
          const headers: Record<string, string> = {
            'x-ms-blob-type': 'BlockBlob',
          };
          if (validate) headers['x-ms-content-crc64'] = crc;
          await bench(
            validate ? 'PUT with CRC64' : 'PUT without CRC64',
            bytes,
            async (id) => {
              const res = await fetch(urls[id], {
                method: 'PUT',
                headers,
                body,
              });
              await res.arrayBuffer();
              if (res.status !== 201)
                throw Error('Unexpected PUT status ' + res.status);
            }
          );
        }
      }
    }
    await bench('HEAD', 0, async (id) => {
      await client(id).getProperties();
    });
    if (process.env.EXTENDED === '1') {
      const block = Buffer.alloc(4 * 1024 * 1024, 89);
      const ids = [0, 1].map((i) =>
        Buffer.from('block-' + i).toString('base64')
      );
      await bench('Put Block', block.length, async (id) => {
        await client(id).stageBlock(ids[0], block, block.length);
      });
      await populate(clients, async (id) =>
        client(id).stageBlock(ids[1], block, block.length)
      );
      await bench('Put Block List', 0, async (id) => {
        await client(id).commitBlockList(ids);
      });
      for (const n of [4096, 65536, 1048576])
        await bench('Range GET', n, async (id) => download(id, n, true));
    }
    if (process.env.EXTENDED === '1' || process.env.LIST_COUNTS) {
      for (const n of (process.env.LIST_COUNTS ?? '100,1000,10000')
        .split(',')
        .map(Number)) {
        const prefix = 'list-' + n + '-';
        const interval = Number(process.env.TAG_INTERVAL ?? 0);
        await populate(n, async (id) =>
          container
            .getBlockBlobClient(prefix + id)
            .upload(
              '',
              0,
              interval
                ? { tags: { kind: id % interval ? 'other' : 'match' + n } }
                : undefined
            )
        );
        if (interval)
          await bench('Tag ' + n, 0, async () => {
            let seen = 0;
            for await (const entry of container.findBlobsByTags(
              `"kind" = 'match${n}'`
            )) {
              if (!entry.name.startsWith(prefix))
                throw Error('Unexpected tag result');
              seen++;
            }
            if (seen !== Math.ceil(n / interval))
              throw Error('Tag count mismatch');
          });
        const first = async (continuationToken: string | undefined) =>
          (
            await container
              .listBlobsFlat({ prefix })
              .byPage({ maxPageSize: 100, continuationToken })
              .next()
          ).value;
        const token = (await first(undefined)).continuationToken;
        for (const [name, marker] of [
          ['First', undefined],
          ['Second', token],
        ] as const) {
          if (name === 'Second' && !token) continue;
          await bench(name + ' page ' + n, 0, async () => {
            const page = await first(marker);
            if (
              page.segment.blobItems.length !==
              Math.min(100, n - (marker ? 100 : 0))
            )
              throw Error('Incorrect page length');
          });
        }
        if (process.env.PAGES_ONLY === '1') continue;
        await bench('List ' + n, 0, async () => {
          let total = 0;
          for await (const page of container.listBlobsFlat({ prefix }).byPage())
            total += page.segment.blobItems.length;
          if (total !== n) throw new Error('Incomplete listing');
        });
      }
    }
    if (process.env.EXTENDED === '1') {
      const doomed = (n: number) => container.getBlockBlobClient('delete-' + n);
      await populate(samplesWithWarmup(), async (id) =>
        doomed(id).upload('', 0)
      );
      let sequence = 0;
      await bench('DELETE', 0, async () => {
        await doomed(sequence++).delete();
      });
    }
    return async (restored) => {
      await containerAt(restored).getBlockBlobClient('blob-0').getProperties();
    };
  },
  process.env.NATIVE_ONLY === '1'
);
