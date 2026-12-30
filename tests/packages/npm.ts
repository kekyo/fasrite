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
import { join } from 'node:path';
import { promisify } from 'node:util';
import { smoke } from './smoke.ts';

const dir = mkdtempSync(join(tmpdir(), 'global install '));
const prefix = join(dir, 'prefix');
const exe = join(prefix, 'bin/fasrite');
const tarballs = new Map<string, Buffer>();
const packages = new Map<string, object>();
const requests = new Set<string>();
const registry = createServer((req, res) => {
  const route = decodeURIComponent(req.url!.slice(1));
  const tar = tarballs.get(route);
  if (tar) {
    requests.add(route);
    res.end(tar);
    return;
  }
  const pkg = packages.get(route);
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
  for (const file of artifacts.sort(
    (a, b) => Number(/^fasrite-\d/.test(a)) - Number(/^fasrite-\d/.test(b))
  )) {
    const path = join(root, file);
    const pkg = JSON.parse(
      execFileSync('tar', ['-xOf', path, 'package/package.json'], {
        encoding: 'utf8',
      })
    );
    const bytes = readFileSync(path);
    const integrity =
      'sha512-' + createHash('sha512').update(bytes).digest('base64');
    tarballs.set(file, bytes);
    packages.set(pkg.name, {
      name: pkg.name,
      'dist-tags': { latest: pkg.version },
      versions: {
        [pkg.version]: { ...pkg, dist: { tarball: url + file, integrity } },
      },
    });
  }
  assert(packages.has('fasrite'));
};
const npm = async (...args: string[]) =>
  await promisify(execFile)(
    'npm',
    [
      ...args,
      '-g',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      '--fetch-retries=0',
      '--prefer-online',
      '--prefix',
      prefix,
      '--cache',
      join(dir, 'cache'),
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
  const [current = 'build/dist', previous] = process.argv.slice(2);
  publish(previous ?? current);
  await npm('i', 'fasrite');
  const version = () =>
    execFileSync(exe, ['--version'], { encoding: 'utf8' }).trim();
  const first = version();
  if (previous) publish(current);
  await npm('update', 'fasrite');
  if (previous) assert.notEqual(version(), first);
  assert.equal(
    version(),
    execFileSync('build/package/trixie-amd64/stage/fasrite', ['--version'], {
      encoding: 'utf8',
    }).trim()
  );
  for (const file of requests) assert.match(file, /^@?fasrite-(linux-x64-)?\d/);
  assert.equal(requests.size, previous ? 4 : 2);
  await smoke(exe, dir);
  assert.match(
    execFileSync(exe, ['--help'], { encoding: 'utf8' }),
    /Usage: fasrite/
  );
  assert.equal(spawnSync(exe, ['--not-an-option']).status, 1);
  await npm('uninstall', 'fasrite');
  assert(!existsSync(exe));
  assert(existsSync(join(dir, 'test data', 'blob')));
  // Some npm versions still install global optional packages with --omit.
  // Reproduce a missing optional dependency independently of that behavior.
  await npm('i', 'fasrite', '--omit=optional');
  rmSync(
    join(prefix, 'lib/node_modules/fasrite/node_modules/@fasrite/linux-x64'),
    { recursive: true, force: true }
  );
  const missing = spawnSync(exe, ['--version'], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--include=optional/);
  await npm('uninstall', 'fasrite');
} finally {
  registry.close();
  rmSync(dir, { recursive: true, force: true });
}
