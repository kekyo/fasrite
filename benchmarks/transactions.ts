// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { queues, tableClient } from '../tests/compatibility/adapter/account.ts';
import { compare, populate, clients } from './suite.ts';
import { samplesWithWarmup } from './measure.ts';

// Keep the initial depth identical for every concurrency. Warm-up deletes
// consume a separate queue, leaving exactly REQUESTS receipts to measure.
const requests = Number(process.env.REQUESTS ?? 2000);
const warmup = samplesWithWarmup() - requests;
const native = process.env.NATIVE_ONLY === '1';
const service = process.env.SERVICE ?? 'all';
assert(['all', 'queue', 'table'].includes(service));
assert(process.env.MODE === 'file' && requests >= clients);
if (service !== 'table')
  await compare(
    'queue',
    async (port, bench) => {
      const at = (port: number) => queues(port).getQueueClient('benchmark');
      const main = at(port);
      const warm = queues(port).getQueueClient('warmup');
      const receipts: { queue: typeof main; id: string; receipt: string }[] =
        [];
      for (const [queue, n] of [
        [warm, warmup],
        [main, requests],
      ] as const) {
        await queue.create();
        await populate(n, () => queue.sendMessage('a'.repeat(1024)));
        assert.equal((await queue.getProperties()).approximateMessagesCount, n);
        for (let remaining = n; remaining > 0;) {
          const { receivedMessageItems: items } = await queue.receiveMessages({
            numberOfMessages: Math.min(remaining, 32),
            visibilityTimeout: 3600,
          });
          assert(items.length > 0);
          for (const item of items)
            receipts.push({
              queue,
              id: item.messageId,
              receipt: item.popReceipt,
            });
          remaining -= items.length;
        }
      }
      let cursor = 0;
      await bench('Delete message', 0, async () => {
        const { queue, id, receipt } = receipts[cursor++];
        await queue.deleteMessage(id, receipt);
      });
      assert.equal(cursor, requests + warmup);
      return async (port) => {
        assert.equal(
          (await at(port).getProperties()).approximateMessagesCount,
          0
        );
      };
    },
    native
  );
if (service !== 'queue')
  await compare(
    'table',
    async (port, bench) => {
      const at = (port: number) => tableClient(port, 'Benchmark');
      const table = at(port);
      await table.createTable();
      const final = new Map<string, number>();
      for (const batch of [1, 10]) {
        await bench('Transaction ' + batch, 0, async (id) => {
          const partitionKey = 'write' + batch + 'x' + id;
          const Amount = (final.get(partitionKey) ?? 0) + 1;
          const rows = Array.from({ length: batch }, (_, i) => ({
            partitionKey,
            rowKey: String(i),
            Amount,
          }));
          const result = await table.submitTransaction(
            rows.map((row) => ['upsert', row, 'Replace'])
          );
          assert.equal(result.subResponses.length, batch);
          final.set(partitionKey, Amount);
        });
      }
      return async (port) => {
        const saved = at(port);
        for (const [pk, n] of final)
          assert.equal((await saved.getEntity(pk, '0')).Amount, n);
      };
    },
    native
  );
