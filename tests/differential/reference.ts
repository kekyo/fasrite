// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
/** Start an isolated reference instance from the pinned checkout.
 * @param path Empty working directory.
 * @param fileMode Persist data on disk.
 * @param service Storage service to run.
 * @returns Disposable Azurite instance.
 */
export const startReference = async (
  path: string,
  fileMode: boolean,
  service: 'blob' | 'table' | 'queue' = 'blob'
) => {
  const child = spawn(
    process.execPath,
    [
      resolve('deps/azurite/dist/src/' + service + '/main.js'),
      '--' + service + 'Port',
      '0',
      '--silent',
      '--disableTelemetry',
      ...(fileMode ? [] : ['--inMemoryPersistence']),
    ],
    { cwd: path, stdio: ['ignore', 'pipe', 'inherit'] }
  );
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  for await (const line of lines) {
    const match = /successfully listens on http:\/\/127\.0\.0\.1:(\d+)/.exec(
      line
    );
    if (match)
      return {
        pid: child.pid!,
        port: Number(match[1]),
        stop: async () => {
          child.kill('SIGINT');
          await exited;
        },
      };
  }
  throw new Error('Azurite startup failed');
};
