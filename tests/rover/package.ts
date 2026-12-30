// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const work = 'build/rover';
const stage = work + '/payload';
const archive = resolve(work, 'windows.zip');
const runtime = 'node-win-x64-24.21.0.tgz';
const digest =
  '122871af42e9a8e53898565bda31e0dfe9765d48ffc878de83dee2c919c8f7f2';
const sha256 = (content: Buffer) =>
  createHash('sha256').update(content).digest('hex');
await mkdir(work, { recursive: true });
await rm(stage, { recursive: true, force: true });
await rm(archive, { force: true });
await mkdir(stage + '/build/windows', { recursive: true });
if (!readdirSync(work).includes(runtime))
  execFileSync(
    'npm',
    ['pack', 'node-win-x64@24.21.0', '--ignore-scripts', '--silent'],
    { cwd: work }
  );
assert.equal(
  sha256(readFileSync(work + '/' + runtime)),
  digest,
  'Invalid Node.js package'
);
execFileSync(
  'tar',
  [
    '-xzf',
    resolve(work, runtime),
    '--strip-components=2',
    'package/bin/node.exe',
  ],
  { cwd: stage }
);

const local = ['node.exe'];
for (const name of ['fasrite', 'fasrite-test', 'native-driver', 'checksum']) {
  const file = 'build/windows/' + name + '.exe';
  execFileSync('x86_64-w64-mingw32-strip', [file, '-o', stage + '/' + file]);
  local.push(file);
}

const files = [
  'package.json',
  'tests/paths.ts',
  'tests/cli.ts',
  'tests/server.ts',
  'tests/rover/verify.ts',
  'tests/compatibility/runner/windows.ts',
  'deps/azurite/package.json',
  ...['account', 'batch', 'factory', 'native'].map(
    (name) => 'tests/compatibility/adapter/' + name + '.ts'
  ),
  ...[
    'libwinpthread-1',
    'libcrypto-3-x64',
    'libssl-3-x64',
    'libxml2-2',
    'liblzma-5',
    'libiconv-2',
    'zlib1',
  ].map((name) => 'build/windows/' + name + '.dll'),
];
if (process.env.DISTRIBUTIONS === '1') {
  const version = readFileSync('build/generated/version.h', 'utf8').match(
    /#define FASRITE_VERSION "(.+)"/
  )![1];
  files.push(
    'tests/packages/npm.ts',
    'tests/packages/smoke.ts',
    'tests/rover/packages.ts',
    'build/generated/version.h',
    'build/dist/fasrite-' + version + '.tgz',
    ...['win32-ia32', 'win32-x64'].map(
      (name) => 'build/dist/@fasrite-' + name + '-' + version + '.tgz'
    )
  );
  const previous = process.env.PREVIOUS_NPM;
  if (previous) {
    const relative = 'build/previous';
    await mkdir(stage + '/' + relative, { recursive: true });
    const archives = readdirSync(previous).filter((file) =>
      /^(?:@fasrite-win32-(?:ia32|x64)|fasrite)-\d[^/]*\.tgz$/.test(file)
    );
    assert.equal(archives.length, 3);
    for (const file of archives) {
      copyFileSync(
        resolve(previous, file),
        stage + '/' + relative + '/' + file
      );
      local.push(relative + '/' + file);
    }
  }
  for (const cpu of ['x86_64', 'x86'])
    for (const suffix of ['.zip', '-setup.exe'])
      files.push('build/dist/fasrite-' + version + '-windows-' + cpu + suffix);
  for (const [spec, file, hash] of [
    [
      'node-win-x86@22.24.0',
      'node-win-x86-22.24.0.tgz',
      '857f51190e54f25f2f9b84495a215881953e6501ae171bf72a6d7ee249f7c501',
    ],
    [
      'npm@10.9.4',
      'npm-10.9.4.tgz',
      '4bfba8a0c823024d1926ec9d97a37a00eb60fd2adf44b3d34a686fc32e8f51e4',
    ],
  ]) {
    if (!readdirSync(work).includes(file))
      execFileSync('npm', ['pack', spec, '--ignore-scripts', '--silent'], {
        cwd: work,
      });
    assert.equal(sha256(readFileSync(work + '/' + file)), hash);
    files.push(work + '/' + file);
  }
}
const collect = (dir: string) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name.startsWith('.') ||
      entry.isSymbolicLink() ||
      /^(?:fixtures|testdata)$/i.test(entry.name)
    )
      continue;
    const path = dir + '/' + entry.name;
    if (entry.isDirectory()) collect(path);
    else if (
      entry.isFile() &&
      /\.(?:js|cjs|mjs|json|wasm|xml|txt|html)$/i.test(entry.name)
    )
      files.push(path);
  }
};
collect('deps/azurite/dist');
collect('deps/azurite/node_modules');
for (const file of [
  'node_modules/mocha/bin/mocha.js',
  'dist/tests/common/EnvironmentFunctions.test.js',
  'dist/tests/common/generatedSerializer.test.js',
  'dist/tests/blob/apis/blockblob.test.js',
  'dist/tests/queue/apis/messages.test.js',
  'dist/tests/table/apis/table.test.js',
])
  assert(files.includes('deps/azurite/' + file), file);

const describe = (base: string, name: string) => {
  assert(!/(?:^|\/)\.\.?(?:\/|$)|[\\:\r\n]/.test(name));
  assert(lstatSync(base + name).isFile(), name);
  const content = readFileSync(base + name);
  return { name, size: content.length, sha256: sha256(content) };
};
const revision = (path: string) =>
  execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
const manifest = {
  fasrite: revision('.'),
  azurite: revision('deps/azurite'),
  node: 'v24.21.0',
  files: [
    ...local.map((name) => describe(stage + '/', name)),
    ...files.map((name) => describe('', name)),
  ],
};
await writeFile(stage + '/manifest.json', JSON.stringify(manifest));
const add = (cwd: string, paths: string[]) =>
  execFileSync('zip', ['-q1', archive, '-@'], {
    cwd,
    input: paths.join('\n') + '\n',
  });
add(stage, [...local, 'manifest.json']);
add('.', files);
execFileSync('unzip', ['-tq', archive]);
const hash = sha256(readFileSync(archive));
await writeFile(archive + '.sha256', hash);
console.log('Windows package', manifest.files.length, 'files', hash);
