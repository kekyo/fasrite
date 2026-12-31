// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  blobSdk,
  connectionString,
  queues,
  tableClient,
} from '../compatibility/adapter/account.ts';

/** Exercise persisted data through the three public services.
 * @param ports Blob, Queue and Table ports.
 * @param write Create fixtures before reading.
 */
export const exercise = async (
  [blob, queue, table]: number[],
  write: boolean
) => {
  const container = blobSdk.BlobServiceClient.fromConnectionString(
    connectionString(blob),
    { retryOptions: { maxTries: 1 } }
  ).getContainerClient('smoke');
  const block = container.getBlockBlobClient('hello');
  const messages = queues(queue).getQueueClient('smoke');
  const rows = tableClient(table, 'Smoke');
  if (write) {
    await container.create();
    await block.uploadData(Buffer.from('hello'));
    await messages.create();
    await messages.sendMessage('hello');
    await rows.createTable();
    await rows.createEntity({ partitionKey: 'p', rowKey: 'r', text: 'hello' });
  }
  assert.equal((await block.downloadToBuffer()).toString(), 'hello');
  assert.equal(
    (await messages.peekMessages()).peekedMessageItems[0]?.messageText,
    'hello'
  );
  assert.equal((await rows.getEntity('p', 'r')).text, 'hello');
};

/** Check a CLI outside its installation directory, including recovery.
 * @param executable Absolute path to the installed program.
 * @param cwd Disposable data directory.
 * @param restricted Optional ring filter and policies for the writer and reader.
 * @param runner Explicit emulator for formats not matched by binfmt_misc.
 * @param upgrade Install the current release after persisting data with the previous one.
 */
export const smoke = async (
  executable: string,
  cwd: string,
  restricted?: { filter: string; write: boolean; policies: string[] },
  runner?: string,
  upgrade?: { version: string; install: () => void }
) => {
  const win = executable.endsWith('.exe') && process.platform !== 'win32';
  const command = runner ?? (win ? 'wine' : executable);
  const options = win || runner ? [executable] : [];
  const env = { ...process.env, LD_LIBRARY_PATH: undefined, WINEDEBUG: '-all' };
  const banner = () =>
    execFileSync(command, [...options, '--version'], {
      cwd,
      env,
      encoding: 'utf8',
    }).trim();
  const versions = [
    ...readFileSync('build/generated/version.h', 'utf8').matchAll(
      /define \w+ "([^"]+)"/g
    ),
  ].map((x) => x[1]);
  for (const write of [true, false]) {
    if (upgrade && !write) upgrade.install();
    const wanted = write && upgrade ? upgrade.version : versions[0];
    assert.equal(
      banner(),
      `fasrite ${wanted} (based on Azurite ${versions[1]}, ${versions[2]})`
    );
    if (!write) {
      const invalid = spawnSync(command, [...options, '--unknown-option'], {
        cwd,
        env,
        encoding: 'utf8',
      });
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /Unknown option/);
    }
    const filtered = restricted?.write === write;
    const consoleTest = process.platform === 'win32' && !(upgrade && write);
    const child = spawn(
      consoleTest
        ? resolve('build/windows/console.exe')
        : filtered
          ? restricted.filter
          : command,
      [
        ...(consoleTest ? [command] : []),
        ...(filtered ? ['1', command] : []),
        ...options,
        ...(restricted?.policies.length
          ? ['--durability', restricted.policies[write ? 0 : 1]]
          : []),
        // Wine is killed by the Unix test harness. Its restart requires
        // writes acknowledged under a synchronous policy.
        ...(win ? ['--durability', 'group'] : []),
        '--blobPort',
        '0',
        '--queuePort',
        '0',
        '--tablePort',
        '0',
        '-s',
        '-l',
        'test data',
        '-d',
        'debug.log',
        '--accountConfigAsJson',
        '{"isBlobVersioningEnabled": false}',
      ],
      { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] }
    );
    const exit = once(child, 'exit');
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    try {
      const ports: number[] = [];
      for await (const line of createInterface({ input: child.stdout })) {
        const match =
          /successfully listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(line);
        if (match) ports.push(Number(match[1]));
        if (ports.length === 3) break;
      }
      assert.equal(ports.length, 3);
      await exercise(ports, write);
    } finally {
      if (consoleTest) child.stdin.end('c');
      else if (
        process.platform === 'win32' &&
        runner &&
        child.pid &&
        child.exitCode === null
      )
        execFileSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f']);
      else child.kill();
      const [code] = await exit;
      clearTimeout(timer);
      if (consoleTest || (!win && process.platform !== 'win32'))
        assert.equal(code, 0);
    }
  }
  console.log('fasrite', versions[0], executable, 'OK');
};

if (import.meta.main) {
  for (const file of process.argv.slice(2)) {
    const dir = mkdtempSync(join(tmpdir(), 'fasrite smoke '));
    try {
      await smoke(resolve(file), dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
