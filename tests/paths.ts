// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import type { ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Resolve a native executable or report in the active test configuration.
 * @param name File relative to the output directory.
 * @returns Absolute path, including when the upstream tests change directory.
 */
export const testPath = (name: string) =>
  resolve(
    process.env.FASRITE_BUILD_DIR ?? resolve(import.meta.dirname, '../build'),
    name
  );

/** Record test process outcomes without copying command lines or credentials.
 * @param child Server launched by the fixture.
 */
export const traceChild = (child: ChildProcess) => {
  if (process.env.FASRITE_DIAGNOSTIC !== '1') return;
  const path = testPath('logs/process.' + child.pid);
  const binary = child.spawnfile;
  child.once('exit', (code, signal) => {
    writeFileSync(
      path,
      JSON.stringify({ binary, pid: child.pid, code, signal })
    );
    if (signal && signal !== 'SIGTERM')
      throw new Error(binary + ' terminated by ' + signal);
  });
};
