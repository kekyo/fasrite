// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { smoke } from './smoke.ts';

const dir = mkdtempSync(join(tmpdir(), 'global install '));
const prefix = join(dir, 'prefix');
const windows = process.platform === 'win32';
const platform =
  process.platform + '-' + (process.env.PACKAGE_ARCH ?? process.arch);
const exe = join(prefix, windows ? 'fasrite.cmd' : 'bin/fasrite');
const installed = join(prefix, windows ? '' : 'lib', 'node_modules/fasrite');
const command = windows ? 'cmd.exe' : exe;
const args = windows ? ['/d', '/c', 'fasrite.cmd'] : [];
if (windows)
  process.env.PATH =
    prefix + ';' + join(process.execPath, '..') + ';' + process.env.PATH;
const tarballs = new Map<string, Buffer>();
let metadata: object;
const requests = new Set<string>();
const registry = createServer((req, res) => {
  const route = decodeURIComponent(req.url!.slice(1));
  const tar = tarballs.get(route);
  if (tar) {
    requests.add(route);
    res.end(tar);
    return;
  }
  const pkg = route === 'fasrite' ? metadata : undefined;
  res.setHeader('Content-Type', 'application/json');
  res.statusCode = pkg ? 200 : 404;
  res.end(JSON.stringify(pkg ?? { error: 'not found' }));
});
registry.listen(0, '127.0.0.1');
await once(registry, 'listening');
const address = registry.address();
assert(address && typeof address !== 'string');
const url = 'http://127.0.0.1:' + address.port + '/';
const publish = (root: string) => {
  const artifacts = readdirSync(root).filter((f) => f.endsWith('.tgz'));
  assert.equal(artifacts.length, 1, 'Expected one complete npm archive');
  const [file] = artifacts;
  const path = resolve(root, file);
  const pkg = JSON.parse(
    execFileSync('tar', ['-xOf', path, 'package/package.json'], {
      encoding: 'utf8',
    })
  );
  assert.equal(pkg.name, 'fasrite');
  assert.equal(file, 'fasrite-' + pkg.version + '.tgz');
  assert.equal(pkg.optionalDependencies, undefined);
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.scripts, undefined);
  const bytes = readFileSync(path);
  const integrity =
    'sha512-' + createHash('sha512').update(bytes).digest('base64');
  tarballs.set(file, bytes);
  metadata = {
    name: pkg.name,
    'dist-tags': { latest: pkg.version },
    versions: {
      [pkg.version]: { ...pkg, dist: { tarball: url + file, integrity } },
    },
  };
  return path;
};
const npm = async (...args: string[]) =>
  await promisify(execFile)(
    process.env.PACKAGE_NPM_CLI ? process.execPath : 'npm',
    [
      ...(process.env.PACKAGE_NPM_CLI ? [process.env.PACKAGE_NPM_CLI] : []),
      ...args,
      '-g',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      '--fetch-retries=0',
      ...(args.includes('--offline') ? [] : ['--prefer-online']),
      '--prefix',
      prefix,
      '--cache',
      join(dir, args.includes('--offline') ? 'offline-cache' : 'cache'),
      '--registry',
      url,
      '--userconfig',
      join(dir, 'npmrc'),
      '--globalconfig',
      join(dir, 'globalrc'),
    ],
    { cwd: dir }
  );
try {
  const [current = 'artifacts', previous] = process.argv.slice(2);
  const initial = publish(previous ?? current);
  await npm('i', 'fasrite');
  // On Windows, cmd.exe searches cwd before PATH. Keep the x64 test
  // runner's node.exe out of the search path for a 32-bit installation.
  const invoke = { cwd: dir, encoding: 'utf8' } as const;
  const version = () =>
    execFileSync(command, [...args, '--version'], invoke).trim();
  const first = version();
  const archive = previous ? publish(current) : initial;
  await npm('update', 'fasrite');
  const currentVersion = version();
  if (previous) assert.notEqual(currentVersion, first);
  assert(
    currentVersion.includes(
      'fasrite ' +
        JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
          .version +
        ' '
    )
  );
  assert.deepEqual(requests, new Set(tarballs.keys()));
  const readme = readFileSync(join(installed, 'README.md'), 'utf8');
  assert.equal(readme, readFileSync('README_pack.md', 'utf8'));
  for (const [, image] of readme.matchAll(/!\[[^\]]*\]\((\.\/[^)]+)\)/g))
    assert(existsSync(join(installed, image)), image);
  assert.deepEqual(readdirSync(join(installed, 'bin')).sort(), [
    'linux-arm64',
    'linux-x64',
    'win32-ia32',
    'win32-x64',
  ]);
  if (windows)
    await smoke(
      join(installed, 'fasrite.mjs'),
      dir,
      undefined,
      process.execPath
    );
  else await smoke(exe, dir);
  assert.match(
    execFileSync(command, [...args, '--help'], invoke),
    /Usage: fasrite/
  );
  assert.equal(
    spawnSync(command, [...args, '--not-an-option'], invoke).status,
    1
  );
  await npm('uninstall', 'fasrite');
  assert(!existsSync(exe));
  assert(existsSync(join(dir, 'test data', 'blob')));
  // The archive must be self-contained even without optional packages or install scripts.
  await npm('i', archive, '--omit=optional', '--offline');
  assert.equal(version(), currentVersion);
  rmSync(join(installed, 'bin', platform), { recursive: true });
  const missing = spawnSync(command, [...args, '--version'], invoke);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /missing bundled executable/);
  assert(missing.stderr.includes(platform));
  await npm('uninstall', 'fasrite');
} finally {
  registry.close();
  rmSync(dir, { recursive: true, force: true });
}
