// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { basename, resolve } from 'node:path';
import { artifacts, linuxBases, targets } from '../../packaging/targets.ts';
import { previous } from './previous.ts';
import { exercise } from './smoke.ts';

const run = (...args: string[]) =>
  execFileSync('podman', args, { encoding: 'utf8', timeout: 240000 }).trim();
for (const file of process.argv.slice(2)) {
  const old = previous(file);
  const [name, version, arch] = execFileSync(
    'dpkg-deb',
    ['-f', file, 'Package', 'Version', 'Architecture'],
    { encoding: 'utf8' }
  )
    .trim()
    .split('\n')
    .map((line) => line.split(': ')[1]);
  assert.equal(name, 'fasrite');
  const target = artifacts(targets, version).find(
    (f) => f.format === 'deb' && f.name === basename(file)
  )?.target;
  assert(target, file);
  assert.equal(target.deb, arch);
  const base = linuxBases[target.dist];
  const ports = [10000, 10001, 10002];
  const id = run(
    'run',
    '-d',
    '--pull=missing',
    '--stop-signal=SIGKILL',
    ...ports.flatMap((p) => ['-p', '127.0.0.1::' + p]),
    ...(old ? ['-v', old.file + ':/tmp/previous.deb:ro'] : []),
    '-v',
    resolve(file) + ':/tmp/current.deb:ro',
    '-v',
    resolve('packaging/multiarch.sh') + ':/tmp/multiarch.sh:ro',
    'docker.io/amd64/' + base,
    'sleep',
    'infinity'
  );
  try {
    const inside = (...args: string[]) =>
      run('exec', '-e', 'DEBIAN_FRONTEND=noninteractive', id, ...args);
    // Minimal images may exclude documentation during installation.
    inside('dpkg-deb', '--extract', '/tmp/current.deb', '/tmp/package');
    const docs = '/tmp/package/usr/share/doc/fasrite';
    const manual = '/tmp/package/usr/share/man/man1/fasrite.1.gz';
    assert.equal(
      inside('find', docs, manual, '-type', 'f', '!', '-perm', '0644'),
      ''
    );
    assert.match(inside('cat', docs + '/NOTICE'), /\bcopyright\b/);
    assert.match(inside('cat', docs + '/copyright'), /^Copyright .*\b\d{4}\b/m);
    assert(
      inside('gzip', '-dc', docs + '/changelog.gz').startsWith(
        'fasrite (' + version + ') ' + target.dist + ';'
      )
    );
    assert.match(inside('gzip', '-dc', manual), /^\.TH FASRITE 1 /m);
    if (arch !== 'amd64') inside('bash', '/tmp/multiarch.sh', arch);
    inside('apt-get', 'update', '-qq');
    const mapped = ports.map((p) =>
      Number(run('port', id, String(p)).split(':').at(-1))
    );
    for (const step of ['install', 'reinstall', 'restore']) {
      if (step === 'restore') {
        inside('apt-get', '-y', 'remove', 'fasrite:' + arch);
        inside('sh', '-c', '! command -v fasrite');
      }
      const upgradeFrom = step === 'install' ? old : undefined;
      inside(
        'apt-get',
        'install',
        '--no-install-recommends',
        '--reinstall',
        '-y',
        upgradeFrom ? '/tmp/previous.deb' : '/tmp/current.deb'
      );
      assert(
        inside('fasrite', '--version').startsWith(
          'fasrite ' + (upgradeFrom?.version ?? version) + ' '
        )
      );
      const server = spawn(
        'podman',
        [
          'exec',
          id,
          'sh',
          '-c',
          'echo $$ >/tmp/server; exec fasrite -s -l /work -d /tmp/debug --blobHost 0.0.0.0 --queueHost 0.0.0.0 --tableHost 0.0.0.0',
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] }
      );
      const stopped = once(server, 'exit');
      let n = 0;
      for await (const line of createInterface({ input: server.stdout }))
        if (line.includes('successfully listening') && ++n === 3) break;
      assert.equal(n, 3);
      await exercise(mapped, step === 'install');
      inside('sh', '-c', 'kill -TERM "$(cat /tmp/server)"');
      assert.equal((await stopped)[0], 0);
    }
    inside('apt-get', '-y', 'remove', 'fasrite:' + arch);
    inside('sh', '-c', '! command -v fasrite && test -d /work/blob');
    console.log(file, inside('cat', '/tmp/debug').match(/I\/O: .*/)?.[0], 'OK');
  } finally {
    run('rm', '-fv', id);
  }
}
