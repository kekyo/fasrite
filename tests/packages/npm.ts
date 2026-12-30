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
    process.env.PACKAGE_NPM_CLI ? process.execPath : 'npm',
    [
      ...(process.env.PACKAGE_NPM_CLI ? [process.env.PACKAGE_NPM_CLI] : []),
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
  // On Windows, cmd.exe searches cwd before PATH. Keep the x64 test
  // runner's node.exe out of the search path for a 32-bit installation.
  const invoke = { cwd: dir, encoding: 'utf8' } as const;
  const version = () =>
    execFileSync(command, [...args, '--version'], invoke).trim();
  const first = version();
  if (previous) publish(current);
  await npm('update', 'fasrite');
  if (previous) assert.notEqual(version(), first);
  assert(
    version().includes(
      'fasrite ' +
        JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
          .version +
        ' '
    )
  );
  for (const file of requests)
    assert(
      file.startsWith('@fasrite-' + platform + '-') || /^fasrite-\d/.test(file),
      file
    );
  assert.equal(requests.size, previous ? 4 : 2);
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
  // Some npm versions still install global optional packages with --omit.
  // Reproduce a missing optional dependency independently of that behavior.
  await npm('i', 'fasrite', '--omit=optional');
  rmSync(join(installed, 'node_modules/@fasrite/' + platform), {
    recursive: true,
    force: true,
  });
  const missing = spawnSync(command, [...args, '--version'], invoke);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--include=optional/);
  await npm('uninstall', 'fasrite');
} finally {
  registry.close();
  rmSync(dir, { recursive: true, force: true });
}
