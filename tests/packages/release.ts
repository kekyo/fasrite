// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { artifacts, portableFormats, select } from '../../packaging/targets.ts';
import { inspectImages } from '../../packaging/release.ts';

const [, , os, cpu, dist] = process.argv;
const builds = select('all', os, cpu, dist);
const dir = 'artifacts';
const manifest = JSON.parse(readFileSync(dir + '/manifest.json', 'utf8'));
const header = readFileSync('build/generated/version.h', 'utf8');
const version = header.match(/#define FASRITE_VERSION "(.+)"/)![1];
assert.equal(manifest.version, version);
const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();
assert.equal(manifest.revision, revision);
const files = artifacts(builds, version);
assert.deepEqual(
  readdirSync(dir).sort(),
  [...files.map((f) => f.name), 'manifest.json', 'SHA256SUMS'].sort()
);
assert.deepEqual(
  manifest.files.map((f: { name: string }) => f.name),
  files.map((f) => f.name)
);
execFileSync('sha256sum', ['--check', 'SHA256SUMS'], {
  cwd: dir,
  stdio: 'inherit',
});
const images = builds.filter((t) => t.formats.includes('image'));
assert.deepEqual(manifest.images, inspectImages(images, version, revision));
const test = (name: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
  execFileSync(process.execPath, ['tests/packages/' + name + '.ts', ...args], {
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
const npmArgs = [
  dir,
  ...(process.env.PREVIOUS_NPM ? [process.env.PREVIOUS_NPM] : []),
];
const archives = (format: string, cpu?: string) =>
  files
    .filter((f) => f.format === format && (!cpu || f.target?.cpu === cpu))
    .map((f) => dir + '/' + f.name);

for (const t of builds) {
  const format = portableFormats[t.os];
  if (!t.formats.includes(format)) continue;
  const portable = archives(format, t.cpu);
  const app = archives('appimage', t.cpu);
  if (t.os === 'windows') {
    // Wine 9 expects system32 during first-time prefix initialization.
    const prefix = resolve('build/package/wine');
    mkdirSync(prefix + '/drive_c/windows/system32', { recursive: true });
    test('portable', portable, {
      WINEPREFIX: prefix,
      WINEARCH: 'win64',
      WINEDEBUG: '-all',
    });
    test('nsis', archives('nsis', t.cpu));
    continue;
  }
  if (t.cpu === 'i686') {
    // Keep the 32-bit Linux runtime and all its apt dependencies on Debian.
    execFileSync(
      'podman',
      [
        'run',
        '--rm',
        '-v',
        process.cwd() + ':/src:ro',
        '-v',
        process.execPath + ':/usr/bin/node:ro',
        '-w',
        '/src',
        'localhost/fasrite-build:trixie-i686',
        'bash',
        '-ec',
        'apt-get update -qq && apt-get install -y --no-install-recommends tar gzip curl openssl && node tests/packages/portable.ts "$1" && APPIMAGE_NO_FUSE=1 node tests/packages/appimage.ts "$2"',
        '--',
        portable[0],
        app[0],
      ],
      { stdio: 'inherit' }
    );
    continue;
  }
  const root = resolve('build/package/' + t.id);
  const env: NodeJS.ProcessEnv =
    t.cpu === 'amd64' ? {} : { QEMU_LD_PREFIX: root + '/sysroot' };
  test('portable', portable, env);
  if (app.length) test('appimage', app, env);
  if (t.cpu === 'amd64') test('npm', npmArgs);
  if (t.cpu === 'arm64') {
    // Run npm and its installed launcher using a real AArch64 Node.js.
    const work = resolve('build/package/node-arm64');
    const file = 'node-linux-arm64-22.24.0.tgz';
    mkdirSync(work, { recursive: true });
    if (!existsSync(work + '/' + file))
      execFileSync(
        'npm',
        ['pack', '--ignore-scripts', 'node-linux-arm64@22.24.0'],
        { cwd: work }
      );
    assert.equal(
      createHash('sha256')
        .update(readFileSync(work + '/' + file))
        .digest('hex'),
      '8958ec916c5bdc12d604382e044aaae76c174ce5bf4daf7774f09790f211dcca'
    );
    execFileSync('tar', ['-xf', file, 'package/bin/node'], { cwd: work });
    const arm = {
      ...env,
      PACKAGE_ARCH: 'arm64',
      PATH: work + '/package/bin:' + process.env.PATH,
      QEMU_SET_ENV: 'LD_LIBRARY_PATH=' + root + '/stage',
    };
    assert.equal(
      execFileSync('node', ['-p', 'process.arch'], {
        env: { ...process.env, ...arm },
        encoding: 'utf8',
      }).trim(),
      'arm64'
    );
    test('npm', npmArgs, arm);
  }
}
if (images.length === 1)
  test('image', [manifest.images[0].ref], { PLATFORM: images[0].oci! });
if (images.length > 1) test('manifest', []);
// Each distribution runs in its own clean containers. Limit concurrency to
// three apt installations even for a full release.
const groups = [...new Set(builds.filter((t) => t.deb).map((t) => t.dist))];
const results = await Promise.all(
  groups.map(async (dist) => {
    const packages = files
      .filter((f) => f.format === 'deb' && f.target?.dist === dist)
      .map((f) => dir + '/' + f.name);
    assert(packages.length);
    const child = spawn(
      process.execPath,
      ['tests/packages/deb.ts', ...packages],
      { stdio: 'inherit' }
    );
    const [code] = await once(child, 'exit');
    return { dist, code };
  })
);
for (const { dist, code } of results) assert.equal(code, 0, dist);
