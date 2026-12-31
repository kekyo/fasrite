// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { packet } from './native.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import { createInterface } from 'node:readline';

/** The account model supplied by the official Blob factory. */
export type AccountStore = {
  hasBlobVersioningEnabledInConfiguration(): boolean;
  isBlobVersioningEnabled(account: string): boolean;
};
type Call = { id: string; account: string; method: string; path: string };

/** Connect the official JS account policy and scheduling hooks to native batch operations.
 * @param driver Native executable linked with the same service objects as fasrite.
 * @param store Upstream account model, mutable during the test.
 * @returns Server with an interceptable delete operation.
 */
export const batchServer = (driver: string, store: AccountStore) => {
  const config = { host: '127.0.0.1', port: 0 };
  let commands: Writable;
  const resume = async (call: Call, account: string) => {
    if (account !== call.account || !/^[a-f0-9-]+$/.test(call.id))
      throw new Error('Invalid native callback');
    const isBlobVersioningEnabled =
      await store.isBlobVersioningEnabled(account);
    if (
      !commands.write(packet({ id: call.id, result: isBlobVersioningEnabled }))
    )
      await once(commands, 'drain');
  };
  const metadataStore = { deleteBlob: resume };
  let stop: (() => Promise<void>) | undefined;
  return {
    config,
    metadataStore,
    async start() {
      const child = spawn(
        driver,
        process.env.FASRITE_MODE === 'file' ? ['batch-state'] : [],
        {
          stdio: ['pipe', 'pipe', 'inherit'],
        }
      );
      commands = child.stdin;
      const kill = () => {
        child.kill();
      };
      process.once('exit', kill);
      const exited = once(child, 'exit');
      stop = async () => {
        kill();
        await exited;
        process.off('exit', kill);
      };
      const lines = createInterface({ input: child.stdout });
      const [line] = await Promise.race([once(lines, 'line'), exited]);
      const match = /^Listening on 127\.0\.0\.1:(\d+)$/.exec(String(line));
      if (!match) throw new Error('Batch driver startup failed');
      config.port = Number(match[1]);
      process.env.FASRITE_ACTIVE_PORT = String(config.port);
      process.env.FASRITE_ACTIVE_DRIVER = 'batch-driver';
      lines.on('line', async (text) => {
        const call: Call = JSON.parse(text);
        const dispatch =
          call.method === 'DELETE' ? metadataStore.deleteBlob : resume;
        try {
          await dispatch(call, call.account);
        } catch (error) {
          console.error(error);
          kill();
        }
      });
    },
    close: async () => {
      await stop?.();
      delete process.env.FASRITE_ACTIVE_PORT;
      delete process.env.FASRITE_ACTIVE_DRIVER;
    },
    clean: async () => {},
  };
};
