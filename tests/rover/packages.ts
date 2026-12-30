// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { smoke } from '../packages/smoke.ts';

for (const [folder, archive, strip] of [
  ['npm', 'npm-10.9.4.tgz', '1'],
  ['x86', 'node-win-x86-22.24.0.tgz', '2'],
]) {
  mkdirSync(folder);
  execFileSync('tar.exe', [
    '-xf',
    'build/rover/' + archive,
    '-C',
    folder,
    '--strip-components',
    strip,
    ...(folder === 'x86' ? ['package/bin/node.exe'] : []),
  ]);
}

const version = readFileSync('build/generated/version.h', 'utf8').match(
  /#define FASRITE_VERSION "(.+)"/
)![1];
const pathKey = 'HKCU\\Environment';
const userPath = () =>
  spawnSync('reg.exe', ['query', pathKey, '/v', 'Path'], { encoding: 'utf8' })
    .stdout.trim()
    .split(/REG_(?:EXPAND_)?SZ\s+/)
    .at(-1) ?? '';
const readPath = () =>
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "[Environment]::GetEnvironmentVariable('Path','User')",
    ],
    { encoding: 'utf8' }
  ).trim();
const install = (file: string, tail: string) => {
  const result = spawnSync(file, ['/S', tail], {
    windowsVerbatimArguments: true,
    timeout: 60000,
  });
  assert.equal(result.status, 0, file + ' failed: ' + result.error);
};
for (const cpu of ['x86_64', 'x86']) {
  const prefix = resolve('build/dist/fasrite-' + version + '-windows-' + cpu);
  const work = mkdtempSync(resolve('distribution-'));
  execFileSync('tar.exe', ['-xf', prefix + '.zip', '-C', work]);
  const portable = join(work, readdirSync(work)[0], 'fasrite.exe');
  await smoke(portable, mkdtempSync(join(work, 'portable-')));
  const key =
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\fasrite-' +
    cpu;
  assert.equal(
    spawnSync('reg.exe', ['query', key]).status,
    1,
    'Existing installation on test machine'
  );
  const before = userPath();
  const dir = join(work, 'installed');
  const uninstaller = join(dir, 'Uninstall.exe');
  try {
    // NSIS requires an unquoted /D= tail, even when the path contains spaces.
    for (let i = 0; i < 2; i++) install(prefix + '-setup.exe', '/D=' + dir);
    const path = readPath();
    assert.equal(path.split(';').filter((p) => p === dir).length, 1);
    const lookup = execFileSync(
      'cmd.exe',
      ['/d', '/c', 'fasrite', '--version'],
      {
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([key]) => key.toUpperCase() !== 'PATH'
            )
          ),
          Path: path + ';' + process.env.PATH,
        },
        cwd: work,
        encoding: 'utf8',
      }
    );
    assert(lookup.startsWith('fasrite ' + version + ' '));
    await smoke(
      join(dir, 'fasrite.exe'),
      mkdtempSync(join(work, 'installed-'))
    );
  } finally {
    if (existsSync(uninstaller)) install(uninstaller, '_?=' + dir);
    assert.equal(userPath(), before, 'Installer changed previous PATH');
    assert(!existsSync(join(dir, 'fasrite.exe')));
  }
  const node = cpu === 'x86' ? resolve('x86/node.exe') : process.execPath;
  const platform = execFileSync(node, ['-p', 'process.arch'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(platform, cpu === 'x86' ? 'ia32' : 'x64');
  console.log(
    'Windows x64, Node.js',
    platform,
    execFileSync(node, ['-v'], { encoding: 'utf8' }).trim()
  );
  const config = {
    ...process.env,
    PACKAGE_NPM_CLI: resolve('npm/bin/npm-cli.js'),
  };
  execFileSync(
    node,
    [
      'tests/packages/npm.ts',
      'build/dist',
      ...(existsSync('build/previous') ? ['build/previous'] : []),
    ],
    {
      env: config,
      stdio: 'inherit',
      timeout: 150000,
    }
  );
}
