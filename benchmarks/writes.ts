// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import {
  blobSdk,
  connectionString,
  queues,
  tableClient,
} from '../tests/compatibility/adapter/account.ts';
import { clients, compare } from './suite.ts';

const bytes = Number(process.env.BYTES ?? 1024);
const batch = Number(process.env.BATCH ?? 10);
const text = 'a'.repeat(bytes);
const selected = process.env.SERVICE ?? 'all';
if (
  !['all', 'blob', 'queue', 'table'].includes(selected) ||
  process.env.MODE !== 'file' ||
  !Number.isSafeInteger(batch) ||
  batch < 1 ||
  batch > 100
)
  throw Error('Invalid file write scenario');
const blobAt = (port: number) =>
  blobSdk.BlobServiceClient.fromConnectionString(connectionString(port), {
    retryOptions: { maxTries: 1 },
  }).getContainerClient('writes');
if (selected === 'all' || selected === 'blob')
  await compare(
    'blob',
    async (port, bench) => {
      const c = blobAt(port);
      await c.create();
      const blobs = Array.from({ length: clients }, (_, i) =>
        c.getBlockBlobClient('writer-' + i)
      );
      const body = Buffer.from(text);
      await bench('PUT', bytes, async (id) => {
        await blobs[id].upload(body, bytes);
      });
      if (process.env.METADATA === '1')
        await bench('Metadata', 0, async (id) => {
          await blobs[id].setMetadata({ source: 'writes' });
        });
      return async (restored) => {
        if (
          !(
            await blobAt(restored)
              .getBlockBlobClient('writer-0')
              .downloadToBuffer()
          ).equals(body)
        )
          throw Error('Blob recovery failed');
      };
    },
    true
  );

if (selected === 'all' || selected === 'queue')
  await compare(
    'queue',
    async (port, bench) => {
      const q = queues(port).getQueueClient('writes');
      await q.create();
      await bench('Send', bytes, async () => {
        await q.sendMessage(text);
      });
      if (process.env.METADATA === '1')
        await bench('Receive', bytes, async () => {
          if (
            (await q.receiveMessages({ visibilityTimeout: 3600 }))
              .receivedMessageItems[0]?.messageText !== text
          )
            throw Error('Queue payload mismatch');
        });
      return async (restored) => {
        await queues(restored).getQueueClient('writes').getProperties();
      };
    },
    true
  );

if (selected === 'all' || selected === 'table')
  await compare(
    'table',
    async (port, bench) => {
      const t = tableClient(port, 'Writes');
      await t.createTable();
      let value = 0;
      await bench('Batch ' + batch, 0, async (id) => {
        const partitionKey = 'writer-' + id;
        const rows = Array.from({ length: batch }, (_, i) => ({
          partitionKey,
          rowKey: String(i),
          Value: ++value,
        }));
        const r = await t.submitTransaction(
          rows.map((row) => ['upsert', row, 'Replace'])
        );
        if (r.subResponses.length !== batch)
          throw Error('Incomplete transaction');
      });
      return async (restored) => {
        await tableClient(restored, 'Writes').getEntity('writer-0', '0');
      };
    },
    true
  );
