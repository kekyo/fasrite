// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { testPath } from './paths.ts';

/** Check the same argument contract on native Windows, Wine and Linux. */
export const checkArguments = async () => {
  const wine = process.env.FASRITE_WINE === '1';
  const executable =
    wine || process.platform === 'win32'
      ? testPath('windows/fasrite.exe')
      : testPath('fasrite');
  const cwd = await mkdtemp(testPath('cli-'));
  const run = (...args: string[]) =>
    spawnSync(wine ? 'wine' : executable, wine ? [executable, ...args] : args, {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
    });
  try {
    for (const arg of ['--help', '-h', 'help']) {
      const help = run(arg);
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /Usage: fasrite/);
      for (const name of [
        '-l, --location',
        '-s, --silent',
        '--service',
        '--inMemoryPersistence',
        '--blobPort',
        '--accountConfigAsJson',
      ])
        assert(help.stdout.includes(name), name);
    }
    for (const args of [
      ['--unknown'],
      ['--port', '65536'],
      ['--queuePort', '-2'],
      ['--blobPort=abc'],
      ['--tablePort='],
      ['--port', '0', '--blobPort', '0'],
      ['--service', 'blob', '--tablePort', '0'],
      ['--silent', '--accessLog'],
      ['--accountConfigFilePath', 'a', '--accountConfigAsJson', '{}'],
      ['-l'],
      ['--location', '--silent'],
      ['--inMemoryPersistence', '-l', 'data'],
      ['--inMemoryPersistence', '--accountStorePath', 'account.json'],
    ]) {
      const result = run(...args);
      assert.equal(result.status, 1, JSON.stringify(args));
      assert.match(result.stderr, /--[a-z]/);
      assert(!result.stdout.includes('listening'));
    }
    assert.deepEqual(await readdir(cwd), []);
  } finally {
    await rm(cwd, { recursive: true });
  }
};
