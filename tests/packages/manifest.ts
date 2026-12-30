// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { targets } from '../../packaging/targets.ts';

const podman = (...args: string[]) =>
  execFileSync('podman', args, { encoding: 'utf8', timeout: 180000 }).trim();
const version = readFileSync('build/generated/version.h', 'utf8').match(
  /#define FASRITE_VERSION "(.+)"/
)![1];
const tag = 'localhost/fasrite:' + version;
const platforms = targets
  .filter((t) => t.formats.includes('image'))
  .map((t) => t.oci!);
const list = JSON.parse(podman('manifest', 'inspect', tag));
const actual = list.manifests.map(
  ({
    platform: p,
  }: {
    platform: { os: string; architecture: string; variant?: string };
  }) =>
    [p.os, p.architecture, p.architecture === 'arm' ? p.variant : '']
      .filter(Boolean)
      .join('/')
);
assert.deepEqual(actual.sort(), [...platforms].sort());
assert.equal(
  new Set(list.manifests.map((entry: { digest: string }) => entry.digest)).size,
  4
);
const id = podman(
  'run',
  '--rm',
  '-d',
  '-p',
  '127.0.0.1::5000',
  'docker.io/library/registry:2'
);
try {
  const registry = podman('port', id, '5000');
  const ref = registry + '/fasrite:' + version;
  podman(
    'manifest',
    'push',
    '--all',
    '--tls-verify=false',
    tag,
    'docker://' + ref
  );
  for (const platform of ['', ...platforms]) {
    const spec = platform ? ['--platform', platform] : [];
    podman('pull', '--tls-verify=false', ...spec, ref);
    const banner = podman(
      'run',
      '--rm',
      '--pull=never',
      ...spec,
      ref,
      'fasrite',
      '--version'
    );
    assert(banner.startsWith('fasrite ' + version + ' '));
    console.log(platform || 'auto', banner);
    if (platform) {
      execFileSync(process.execPath, ['tests/packages/image.ts', ref], {
        env: { ...process.env, ENGINE: 'podman', PLATFORM: platform },
        stdio: 'inherit',
      });
    }
  }
  if (process.env.DOCKER_SSH) {
    const port = registry.split(':')[1];
    execFileSync(
      process.env.DOCKER_SSH,
      ['-R', port + ':' + registry, 'bash -se'],
      {
        input: `
      for platform in auto ${platforms.join(' ')}; do
        spec=""
        if [ "$platform" != auto ]; then spec="--platform $platform"; fi
        docker pull $spec ${ref}
        docker run --pull=never --rm $spec ${ref} fasrite --version | grep -F 'fasrite ${version} '
        if [ "$platform" != auto ]; then
          PLATFORM="$platform" ENGINE=docker bin/node tests/packages/image.ts ${ref}
        fi
      done
    `,
        stdio: ['pipe', 'inherit', 'inherit'],
      }
    );
  }
} finally {
  podman('stop', id);
}
