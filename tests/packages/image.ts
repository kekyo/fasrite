// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { account, blobSdk, key } from '../compatibility/adapter/account.ts';
import { exercise } from './smoke.ts';

const engine = process.env.ENGINE ?? 'podman';
const image = process.argv[2] ?? 'localhost/fasrite:dev';
const run = (...args: string[]) => {
  if (args[0] === 'run' && process.env.PLATFORM)
    args.splice(1, 0, '--platform', process.env.PLATFORM);
  return execFileSync(engine, args, {
    encoding: 'utf8',
    timeout: 60000,
  }).trim();
};
const root = mkdtempSync(join(tmpdir(), 'fasrite image '));
const volume = run('volume', 'create');
const hosts = [
  '--blobHost',
  '0.0.0.0',
  '--queueHost',
  '0.0.0.0',
  '--tableHost',
  '0.0.0.0',
];
const defaults = [10000, 10001, 10002];

const scenario = async (
  mount: string,
  command: string[],
  ports: number[],
  write: boolean,
  kill: boolean,
  extra: string[] = [],
  verify: ((port: number) => Promise<void>) | undefined = undefined
) => {
  const id = run(
    'run',
    '--pull=never',
    '-d',
    '-v',
    mount + ':/data',
    ...(mount === root && engine === 'docker'
      ? ['--user', process.getuid!() + ':' + process.getgid!()]
      : []),
    ...extra,
    ...ports.flatMap((p) => ['-p', '127.0.0.1::' + p]),
    image,
    ...command
  );
  try {
    const logs = spawn(engine, ['logs', '-f', id], {
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 30000,
    });
    const seen: number[] = [];
    try {
      for await (const line of createInterface({ input: logs.stdout })) {
        const found =
          /successfully listening at https?:\/\/0\.0\.0\.0:(\d+)/.exec(line);
        if (found) seen.push(Number(found[1]));
        if (seen.length === ports.length) break;
      }
    } finally {
      logs.kill();
    }
    assert.deepEqual(seen, ports);
    const mapped = ports.map((p) =>
      Number(run('port', id, String(p)).split(':').at(-1))
    );
    if (verify) await verify(mapped[0]);
    else if (ports.length === 3) await exercise(mapped, write);
    else {
      const response = await fetch('http://127.0.0.1:' + mapped[0] + '/');
      assert(response.status >= 400 && response.status < 500);
      assert.equal(run('logs', id).match(/successfully listening/g)?.length, 1);
    }
    if (kill) run('kill', id);
    else run('stop', '-t', '5', id);
    assert.equal(
      run('inspect', '--format', '{{.State.ExitCode}}', id),
      kill ? '137' : '0'
    );
  } finally {
    run('rm', '-fv', id);
  }
};

try {
  assert.match(
    run('run', '--pull=never', '--rm', image, 'cat', '/etc/os-release'),
    /^ID=alpine$/m
  );
  assert.match(
    run('run', '--pull=never', '--rm', image, 'azurite', '--version'),
    /^fasrite /
  );
  await scenario(volume, [], defaults, true, false);
  await scenario(volume, [], defaults, false, true);
  await scenario(volume, [], defaults, false, false);
  // Stop the container immediately after acknowledging both accounts.
  for (const single of [true, false]) {
    for (const write of [true, false]) {
      await scenario(
        volume,
        single
          ? ['azurite-blob', '-l', '/data/single', '--blobHost', '0.0.0.0']
          : [],
        single ? [10000] : defaults,
        write,
        false,
        ['-e', 'AZURITE_ACCOUNTS=' + account + ':' + key + ';another:' + key],
        async (port) => {
          for (const id of [account, 'another']) {
            const c = new blobSdk.BlobServiceClient(
              'http://127.0.0.1:' + port + '/' + id,
              new blobSdk.StorageSharedKeyCredential(id, key),
              { retryOptions: { maxTries: 1 } }
            ).getContainerClient('accounts');
            const b = c.getBlockBlobClient('item');
            if (write) {
              await c.create();
              await b.upload(id, id.length);
            }
            assert.equal((await b.downloadToBuffer()).toString(), id);
          }
        }
      );
    }
  }
  const custom = [
    'azurite',
    '-l',
    '/data/test data',
    '-d',
    '/data/debug.log',
    ...hosts,
    '--blobPort',
    '7777',
    '--queuePort',
    '8888',
    '--tablePort',
    '9999',
    '--loose',
    '--skipApiVersionCheck',
  ];
  await scenario(root, custom, [7777, 8888, 9999], true, false);
  await scenario(root, custom, [7777, 8888, 9999], false, false);
  const debug = readFileSync(join(root, 'debug.log'), 'utf8');
  assert.match(debug, /I\/O: (POSIX \+ libuv|io_uring)/);
  console.log(image, debug.match(/I\/O: .*/)?.[0]);
  for (const name of ['blob', 'queue', 'table']) {
    await scenario(
      volume,
      [
        'azurite-' + name,
        '--' + name + 'Host',
        '0.0.0.0',
        '--inMemoryPersistence',
      ],
      [defaults[['blob', 'queue', 'table'].indexOf(name)]],
      true,
      false
    );
  }
  for (let i = 0; i < 2; i++)
    await scenario(
      volume,
      ['fasrite', '--inMemoryPersistence', ...hosts],
      defaults,
      true,
      false
    );
  process.env.AZURITE_ACCOUNTS = 'custom:' + key;
  const blob = [
    'azurite-blob',
    '--blobHost',
    '0.0.0.0',
    '--inMemoryPersistence',
    '--extentMemoryLimit',
    '16',
    '--blobKeepAliveTimeout',
    '2',
    '--disableProductStyleUrl',
    '--disableTelemetry',
    '-s',
    '--accountConfigAsJson',
    'custom:{"isBlobVersioningEnabled": true}',
  ];
  for (const skip of [false, true]) {
    await scenario(
      root,
      blob,
      [10000],
      true,
      false,
      [
        '-e',
        'AZURITE_ACCOUNTS',
        ...(skip ? ['-e', 'AZURITE_SKIP_API_VERSION_CHECK=true'] : []),
      ],
      async (port) => {
        const url = 'http://127.0.0.1:' + port + '/custom';
        const service = new blobSdk.BlobServiceClient(
          url,
          new blobSdk.StorageSharedKeyCredential('custom', key)
        );
        await service.getContainerClient('valid').create();
        const response = await fetch(url + '?comp=list', {
          headers: { 'x-ms-version': 'invalid' },
        });
        assert.equal(response.status, skip ? 403 : 400);
      }
    );
  }
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'key.pem',
      '-out',
      'cert.pem',
    ],
    { cwd: root, stdio: 'ignore' }
  );
  await scenario(
    root,
    [
      ...blob,
      '--cert',
      '/data/cert.pem',
      '--key',
      '/data/key.pem',
      '--oauth',
      'basic',
    ],
    [10000],
    true,
    false,
    ['-e', 'AZURITE_ACCOUNTS'],
    async (port) => {
      const code = execFileSync(
        'curl',
        [
          '--silent',
          '--show-error',
          '--cacert',
          join(root, 'cert.pem'),
          '-o',
          '/dev/null',
          '-w',
          '%{http_code}',
          'https://127.0.0.1:' + port + '/custom?comp=list',
        ],
        { encoding: 'utf8' }
      );
      assert.equal(code, '403');
    }
  );
  writeFileSync(join(root, '__azurite_db_blob__.json'), '{}');
  assert.throws(
    () => run('run', '--rm', '--pull=never', '-v', root + ':/data', image),
    /Azurite workspace detected/
  );
} finally {
  run('volume', 'rm', volume);
  rmSync(root, { recursive: true, force: true });
}
