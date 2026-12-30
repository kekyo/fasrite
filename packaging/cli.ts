// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { targets } from './targets.ts';

const target = process.platform + '-' + process.arch;
const supported = targets.some((t) => t.npm === target);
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

const name = '@fasrite/' + target;
const require = createRequire(import.meta.url);
const missing = (): never => {
  console.error(
    'fasrite: missing ' +
      name +
      '. Run npm i -g fasrite --include=optional to reinstall the matching executable.'
  );
  process.exit(1);
};
const executable = () => {
  try {
    const manifest = require.resolve(name + '/package.json');
    if (require(manifest).version !== require('./package.json').version)
      return missing();
    return join(
      dirname(manifest),
      'bin',
      process.platform === 'win32' ? 'fasrite.exe' : 'fasrite'
    );
  } catch {
    return missing();
  }
};
const child = spawn(executable(), process.argv.slice(2), { stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
  process.on(signal, () => {
    child.kill(signal);
  });
child.once('error', (error) => {
  if ('code' in error && error.code === 'ENOENT') missing();
  console.error('fasrite: ' + error.message);
  process.exitCode = 1;
});
child.once('exit', (code, signal) => {
  process.exitCode =
    code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
});
