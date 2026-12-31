// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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
      assert.match(
        help.stdout,
        /--durability periodic\|group\|strict .*\(periodic\)/
      );
      assert.match(help.stdout, /5 seconds/);
      assert.match(help.stdout, /normal shutdown/);
      assert.match(help.stdout, /crash/i);
      if (!wine && process.platform !== 'win32')
        assert.match(help.stdout, /--hash-workers .*\(2\)/);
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
      ['--durability', 'invalid'],
      ['--durability', ''],
      ['--debug'],
      ['--debug', '.', '--port', '0'],
      ['--tableHost', '::1'],
      ['--queueHost', 'not-a-host'],
      ['--queueKeepAliveTimeout', '-1'],
      ['--blobKeepAliveTimeout', '1.5'],
      ['--blobPort', '11000', '--tablePort', '11000'],
      ['--extentMemoryLimit', '1'],
      ['--inMemoryPersistence', '--extentMemoryLimit=-1'],
      ['--inMemoryPersistence', '--extentMemoryLimit=nan'],
      ['--inMemoryPersistence', '--extentMemoryLimit=1e42'],
      ['--port', '65536'],
      ['--queuePort', '-2'],
      ['--blobPort=abc'],
      ['--tablePort='],
      ['--port', '0', '--blobPort', '0'],
      ['--service', 'blob', '--tablePort', '0'],
      ['--silent', '--accessLog'],
      ['--oauth', 'basic'],
      ['--cert', 'cert.pem'],
      ['--cert', 'cert.pem', '--key', 'key.pem', '--pwd', 'unused'],
      ['--versioning', '--accountConfigAsJson', '{}'],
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
    const file = resolve(cwd, '__azurite_db_account_models__.json');
    const original = '{"collections":[],"databaseVersion":1.5}';
    await writeFile(file, original);
    const conflict = run('--port', '0');
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /--location/);
    assert.equal(await readFile(file, 'utf8'), original);
    assert.deepEqual(await readdir(cwd), [
      '__azurite_db_account_models__.json',
    ]);
  } finally {
    await rm(cwd, { recursive: true });
  }
};

/** Start all three services in an isolated directory using the unified command.
 * @param cwd Working directory used for all relative paths.
 * @param args Common CLI arguments.
 * @param reference Launch the pinned Azurite CLI.
 * @param exercise Check the announced ports in service order.
 * @returns Captured diagnostics.
 */
export const withUnifiedCLI = async (
  cwd: string,
  args: string[],
  reference: boolean,
  exercise: (ports: number[]) => Promise<void>
) => {
  const wine = process.env.FASRITE_WINE === '1' && !reference;
  const binary =
    wine || process.platform === 'win32'
      ? testPath('windows/fasrite.exe')
      : testPath('fasrite');
  const cmd = reference ? process.execPath : wine ? 'wine' : binary;
  const prefix = reference
    ? [resolve(import.meta.dirname, '../deps/azurite/dist/src/azurite.js')]
    : wine
      ? [binary]
      : [];
  const child = spawn(cmd, [...prefix, ...args], {
    cwd,
    timeout: 25000,
    env: { ...process.env, AZURITE_ACCOUNTS: undefined },
  });
  let errors = '';
  child.stderr.on('data', (b) => {
    errors += b;
  });
  const closed = once(child, 'close');
  try {
    const ports: number[] = [];
    for await (const line of createInterface({ input: child.stdout })) {
      const match =
        /^Azurite (Blob|Queue|Table) service is successfully listening at https?:\/\/[^:]+:(\d+)$/.exec(
          line
        );
      if (!match) continue;
      assert.equal(match[1], ['Blob', 'Queue', 'Table'][ports.length]);
      ports.push(Number(match[2]));
      if (ports.length === 3) break;
    }
    assert.equal(new Set(ports).size, 3, errors);
    assert(ports.every((p) => p > 0));
    await exercise(ports);
  } finally {
    child.kill(reference ? 'SIGINT' : 'SIGTERM');
    await closed;
  }
  return errors;
};

/** Exercise relative log paths, service options and redaction on each platform. */
export const checkListeners = async () => {
  const cwd = await mkdtemp(testPath('listeners-'));
  try {
    for (const silent of [false, true]) {
      const flags = [
        '--blobHost=localhost',
        '--tableHost',
        '127.0.0.1',
        '--queueHost',
        'localhost',
        '--blobKeepAliveTimeout=42',
        '--blobPort=0',
        '--queuePort',
        '0',
        '--tablePort',
        '0',
        '--queueKeepAliveTimeout=0',
        '--blobKeepAliveTimeout',
        '1',
        '--tableKeepAliveTimeout',
        '12',
        '--disableTelemetry',
        '--inMemoryPersistence',
        '--extentMemoryLimit',
        '0.5',
        '-d',
        'logs with spaces/debug.log',
        ...(silent ? ['-s'] : []),
      ];
      const output = await withUnifiedCLI(cwd, flags, false, async (ports) => {
        for (const [i, port] of ports.entries()) {
          const signature = ['sig', 's%69g', '%53%49%47'][i];
          const response = await fetch(
            'http://127.0.0.1:' +
              port +
              '/devstoreaccount1?comp=list&' +
              signature +
              '=do-not-print',
            { headers: { Authorization: 'private-token' } }
          );
          await response.text();
          assert.equal(
            response.headers.get('keep-alive'),
            'timeout=' + [1, 5, 12][i]
          );
        }
      });
      if (silent) assert.equal(output, '');
      else assert.match(output, /127\.0\.0\.1 .*sig=\[redacted\]/);
      const file = await readFile(
        resolve(cwd, 'logs with spaces/debug.log'),
        'utf8'
      );
      assert.equal(file.match(/sig=\[redacted\]/g)?.length, silent ? 6 : 3);
      assert.doesNotMatch(output + file, /do-not-print|private-token/);
      assert.deepEqual(await readdir(cwd), ['logs with spaces']);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};
