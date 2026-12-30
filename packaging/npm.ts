// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';
import { targets, type Target } from './targets.ts';

/** Pack the selected executables first, then the matching CLI in an isolated tree.
 * @param selection Native builds to package.
 * @param version Resolved screw-up version shared with the native build.
 * @param dest Absolute directory for release archives.
 */
export const pack = async (
  selection: Target[],
  version: string,
  dest: string
) => {
  const root = 'build/package/npm';
  rmSync(root, { recursive: true, force: true });
  const packOne = (dir: string, metadata: object) => {
    cpSync('LICENSE', dir + '/LICENSE');
    const pkg = {
      version,
      license: 'MIT',
      description: 'Local Azure Blob, Queue and Table storage emulator',
      repository: {
        type: 'git',
        url: 'git+https://github.com/kekyo/fasrite.git',
      },
      ...metadata,
    };
    writeFileSync(dir + '/package.json', JSON.stringify(pkg, null, 2) + '\n');
    execFileSync(
      resolve('node_modules/.bin/screw-up'),
      [
        'pack',
        '--no-git-version-override',
        '--no-merge-files',
        '--pack-destination',
        dest,
      ],
      { cwd: dir, stdio: 'inherit' }
    );
  };
  for (const t of selection) {
    if (!t.npm) continue;
    const dir = root + '/' + t.npm;
    const [os, cpu] = t.npm.split('-');
    cpSync('build/package/' + t.id + '/stage', dir + '/bin', {
      recursive: true,
    });
    packOne(dir, {
      name: '@fasrite/' + t.npm,
      os: [os],
      cpu: [cpu],
      ...(os === 'linux' ? { libc: ['glibc'] } : {}),
      files: ['bin'],
    });
  }
  const dir = root + '/fasrite';
  mkdirSync(dir, { recursive: true });
  await build({
    configFile: false,
    publicDir: false,
    build: {
      target: 'node22',
      outDir: dir,
      lib: {
        entry: resolve('packaging/cli.ts'),
        formats: ['es'],
        fileName: () => 'fasrite.mjs',
      },
      rolldownOptions: {
        external: /^node:/,
        output: { banner: '#!/usr/bin/env node' },
      },
    },
  });
  chmodSync(dir + '/fasrite.mjs', 0o755);
  const optionalDependencies = Object.fromEntries(
    targets
      .filter((t) => t.formats.includes('npm'))
      .map((t) => ['@fasrite/' + t.npm, version])
  );
  packOne(dir, {
    name: 'fasrite',
    files: ['fasrite.mjs'],
    bin: { fasrite: 'fasrite.mjs' },
    engines: { node: '>=22' },
    optionalDependencies,
  });
};
