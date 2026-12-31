// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { startServer } from '../server.ts';
import { tableClient } from '../compatibility/adapter/account.ts';

for (const mode of ['memory', 'file'])
  test(
    'Table types, ordered pages, ETags and atomic updates in ' + mode,
    async () => {
      const dir = await mkdtemp('build/table-');
      const start = async () => {
        const app = await startServer(
          '--service',
          'table',
          ...(mode === 'file'
            ? [
                '--location',
                dir,
                // Unix signals terminate Wine without a Windows console interrupt.
                ...(process.env.FASRITE_WINE === '1'
                  ? ['--durability', 'group']
                  : []),
              ]
            : [])
        );
        return { ...app, table: tableClient(app.port, 'Cities') };
      };
      let app = await start();
      try {
        const t = app.table;
        await t.createTable();
        const pk = "O'Brien";
        const key = (name: string) => ({ partitionKey: pk, rowKey: name });
        await t.createEntity({
          ...key('東'),
          Age: 35,
          value: 100000000000001n,
          active: true,
          when: new Date('2025-01-01'),
          bytes: Buffer.from('hello'),
        });
        const first = await t.getEntity(pk, '東');
        await t.updateEntity({ ...key('東'), Age: 40 }, 'Merge', {
          etag: first.etag,
        });
        await expect(
          t.updateEntity({ ...key('東'), Age: 10 }, 'Merge', {
            etag: first.etag,
          })
        ).rejects.toMatchObject({ statusCode: 412 });
        await t.submitTransaction([
          ['create', { ...key('𐀀'), Age: 30 }],
          ['create', { ...key('\ue000'), Age: 37 }],
        ]);
        await expect(
          t.submitTransaction([
            ['create', { ...key('rollback'), Age: 36 }],
            ['create', { ...key('東'), Age: 1 }],
          ])
        ).rejects.toThrow();
        if (mode === 'file') {
          await app.stop();
          app = await start();
        }
        const saved = await app.table.getEntity(pk, '東');
        expect(saved).toMatchObject({
          Age: 40,
          value: 100000000000001n,
          active: true,
          when: new Date('2025-01-01'),
        });
        expect(Buffer.from(saved.bytes as Uint8Array).toString()).toBe('hello');
        await expect(app.table.getEntity(pk, 'rollback')).rejects.toMatchObject(
          { statusCode: 404 }
        );
        await expect(
          app.table
            .listEntities({ queryOptions: { filter: '("a" eq "a")' } })
            .next()
        ).rejects.toMatchObject({ statusCode: 400 });
        for (const filter of ['true', 'false']) {
          const first = await app.table
            .listEntities({ queryOptions: { filter } })
            .next();
          expect(Boolean(first.done)).toBe(filter === 'false');
        }
        const reversed = [];
        for await (const item of app.table.listEntities({
          queryOptions: { filter: "'O''Brien' eq PartitionKey and 35 lt Age" },
        }))
          reversed.push(item.Age);
        expect(reversed.sort()).toEqual([37, 40]);
        const pages = app.table
          .listEntities({
            queryOptions: {
              filter:
                "PartitionKey eq 'O''Brien' and (Age ge 30 or active eq true)",
            },
          })
          .byPage({ maxPageSize: 1 });
        const names = [];
        for await (const items of pages) {
          expect(items).toHaveLength(1);
          names.push(items[0].rowKey);
          if (names.length > 3) break;
        }
        expect(names).toEqual(['東', '𐀀', '\ue000']);
        await app.table.deleteTable();
      } finally {
        await app.stop();
        await rm(dir, { recursive: true });
      }
    }
  );
