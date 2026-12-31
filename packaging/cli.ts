// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { npmTargets } from './targets.ts';

const target = process.platform + '-' + process.arch;
const supported = npmTargets.some((t) => t.npm === target);
const glibc =
  process.platform !== 'linux' ||
  'glibcVersionRuntime' in
    (process.report.getReport() as { header: object }).header;
if (!supported || !glibc) {
  console.error(
    'fasrite: unsupported platform ' +
      target +
      (glibc ? '' : ' (requires glibc)') +
      '. Use a supported native package or container image.'
  );
  process.exit(1);
}

const executable = join(
  import.meta.dirname,
  'bin',
  target,
  process.platform === 'win32' ? 'fasrite.exe' : 'fasrite'
);
const child = spawn(executable, process.argv.slice(2), { stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
  process.on(signal, () => {
    // Windows broadcasts console interrupts to both processes. Sending a
    // second signal via Node would forcibly terminate the native writer.
    if (process.platform !== 'win32') child.kill(signal);
  });
child.once('error', (error) => {
  if ('code' in error && error.code === 'ENOENT')
    console.error(
      'fasrite: missing bundled executable for ' +
        target +
        '. Reinstall with npm i -g fasrite.'
    );
  else console.error('fasrite: ' + error.message);
  process.exitCode = 1;
});
child.once('exit', (code, signal) => {
  process.exitCode =
    code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
});
