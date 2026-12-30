// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { batchServer, type AccountStore } from './batch.ts';

const load = createRequire(
  new URL('../../../deps/azurite/package.json', import.meta.url)
);
const port = Number(process.env.FASRITE_TEST_PORT);
const service = process.env.FASRITE_TEST_SERVICE ?? 'blob';
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('Invalid endpoint');
const factories: Record<string, string> = {
  blob: './dist/tests/BlobTestServerFactory.js',
  queue: './dist/tests/queue/utils/QueueTestServerFactory.js',
  table: './dist/tests/table/utils/TableTestServerFactory.js',
};
// The runner owns the process and its workspace. Some tests build their URLs
// directly from server.config, even in Azurite's external connection mode.
const factory = load(factories[service]).default;
factory.prototype.createServer = (...args: unknown[]) => {
  const accountStore = args[4] as AccountStore | undefined;
  const driver = process.env.FASRITE_BATCH_DRIVER;
  if (
    driver &&
    accountStore &&
    !accountStore.hasBlobVersioningEnabledInConfiguration()
  )
    return batchServer(driver, accountStore);
  const plain = process.env.FASRITE_UNVERSIONED_PORT;
  const endpoint =
    plain &&
    (accountStore
      ? !accountStore.hasBlobVersioningEnabledInConfiguration()
      : process.env.FASRITE_CONTRACT)
      ? Number(plain)
      : port;
  return {
    config: { host: '127.0.0.1', port: endpoint },
    start: async () => {
      process.env.FASRITE_ACTIVE_PORT = String(endpoint);
      const file = process.env.FASRITE_VERSION_CONFIG;
      if (file && accountStore)
        await writeFile(
          file,
          JSON.stringify({
            isBlobVersioningEnabled:
              accountStore.hasBlobVersioningEnabledInConfiguration(),
          })
        );
    },
    close: async () => {},
    clean: async () => {},
  };
};
