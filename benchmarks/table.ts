// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { tableClient } from '../tests/compatibility/adapter/account.ts';
import { compare, populate } from './suite.ts';

const tableAt = (port: number) => tableClient(port, 'Benchmark');
const depth = Number(process.env.ROWS ?? 1000);
const batch = Number(process.env.BATCH ?? 10);
if (
  !Number.isSafeInteger(depth) ||
  depth < 1 ||
  !Number.isSafeInteger(batch) ||
  batch < 1 ||
  batch > 100
)
  throw new Error('Invalid Table load');
const key = (id: number) => String(id).padStart(10, '0');

await compare(
  'table',
  async (port, bench) => {
    const table = tableAt(port);
    await table.createTable();
    const entity = (i: number) => ({
      partitionKey: 'main',
      rowKey: key(i),
      Amount: i,
    });
    await populate(Math.ceil(depth / 100), async (n) => {
      const rows = Array.from(
        { length: Math.min(depth - 100 * n, 100) },
        (_, i) => entity(100 * n + i)
      );
      await table.submitTransaction(rows.map((e) => ['create', e]));
    });
    await bench('Get entity', 0, async (id) => {
      const row = await table.getEntity('main', key(id % depth));
      if (row.Amount !== id % depth) throw new Error('Unexpected entity');
    });
    const first = Math.max(depth - 10, 0);
    for (const [name, filter] of [
      [
        'Partition range',
        "PartitionKey eq 'main' and RowKey ge '" + key(first) + "'",
      ],
      ['Full scan', 'Amount ge ' + first],
    ]) {
      await bench(name, 0, async () => {
        let n = 0;
        for await (const row of table.listEntities({
          queryOptions: { filter },
        })) {
          if (row.rowKey !== key(first + n++))
            throw new Error('Incorrect row order');
        }
        if (n !== depth - first) throw new Error('Unexpected result size');
      });
    }
    if (process.env.RANGES === '1') {
      for (const [name, start] of [
        ['Head', 0],
        ['Middle', Math.floor(depth / 2)],
        ['Tail', first],
        ['Missing', depth],
      ] as const) {
        const filter =
          "PartitionKey eq 'main' and RowKey ge '" +
          key(start) +
          "' and RowKey lt '" +
          key(start + 10) +
          "'";
        await bench(name + ' range', 0, async () => {
          let n = 0;
          for await (const row of table.listEntities({
            queryOptions: { filter },
          })) {
            if (row.rowKey !== key(start + n++))
              throw Error('Incorrect row order');
          }
          if (n !== Math.min(10, depth - start))
            throw Error('Incorrect bounded result');
        });
      }
    }
    let seq = 0;
    await bench('Transaction ' + batch, 0, async (id) => {
      const rows = Array.from({ length: batch }, (_, i) => ({
        partitionKey: 'write' + id,
        rowKey: key(i),
        Amount: ++seq,
      }));
      const response = await table.submitTransaction(
        rows.map((row) => ['upsert', row, 'Replace'])
      );
      if (response.subResponses.length !== batch)
        throw new Error('Incomplete transaction');
    });
    return async (restored) => {
      await tableAt(restored).getEntity('main', key(0));
    };
  },
  process.env.NATIVE_ONLY === '1'
);
