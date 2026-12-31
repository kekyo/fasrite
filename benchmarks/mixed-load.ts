// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { createInterface } from 'node:readline';
import { blobSdk } from '../tests/compatibility/adapter/account.ts';

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const { url, crc, bytes } = JSON.parse((await lines.next()).value!);
const client = new blobSdk.BlobClient(url, undefined, {
  retryOptions: { maxTries: 1 },
});
const body = Buffer.alloc(bytes, 97);
console.log('ready');
for await (const load of lines) {
  if (load === 'get') {
    const response = await client.download(0, undefined, {
      maxRetryRequests: 0,
    });
    let total = 0;
    for await (const chunk of response.readableStreamBody!)
      total += chunk.length;
    if (total !== bytes) throw Error('Large GET mismatch');
  } else {
    const headers: Record<string, string> = { 'x-ms-blob-type': 'BlockBlob' };
    if (load === 'crc') headers['x-ms-content-crc64'] = crc;
    const response = await fetch(url, { method: 'PUT', headers, body });
    await response.arrayBuffer();
    if (response.status !== 201)
      throw Error('Unexpected PUT ' + response.status);
  }
  console.log('ok');
}
