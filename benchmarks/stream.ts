// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { startServer } from '../tests/server.ts';
import {
  blobSdk,
  connectionString,
} from '../tests/compatibility/adapter/account.ts';

const root = await mkdtemp('build/load-');
const server = await startServer(
  '--location',
  root,
  ...(process.env.BUFFERS ? ['--buffers', process.env.BUFFERS] : [])
);
try {
  const client = blobSdk.BlobServiceClient.fromConnectionString(
    connectionString(server.port),
    { retryOptions: { maxTries: 1 } }
  ).getContainerClient('bigtest');
  await client.create();
  const blob = client.getBlockBlobClient('big');
  for (const mb of [1, 64, 1024]) {
    const input = createHash('sha256'),
      output = createHash('sha256');
    let count = mb * 16;
    const stream = new Readable({
      read: () => {
        if (!count--) {
          stream.push(null);
          return;
        }
        const block = randomBytes(65536);
        block.writeUInt32LE(count);
        input.update(block);
        stream.push(block);
      },
    });
    await blob.upload(stream, mb * 1048576);
    const reply = await blob.download(0);
    let bytes = 0;
    for await (const chunk of reply.readableStreamBody!) {
      output.update(chunk);
      bytes += chunk.length;
    }
    if (!input.digest().equals(output.digest()) || bytes !== mb * 1048576)
      throw Error('Payload mismatch');
    const status = await readFile('/proc/' + server.pid + '/status', 'utf8');
    console.log('Verified MiB', mb, 'peak', status.match(/VmHWM:.*/)?.[0]);
  }
} finally {
  await server.stop();
  await rm(root, { recursive: true });
}
