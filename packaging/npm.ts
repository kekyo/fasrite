// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'vite';
import { npmTargets } from './targets.ts';

/** Bundle the CLI and every supported native runtime in one npm archive.
 * @param version Resolved screw-up version shared with the native build.
 * @param dest Absolute directory for release archives.
 */
export const pack = async (version: string, dest: string) => {
  const dir = 'build/package/npm';
  rmSync(dir, { recursive: true, force: true });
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
  for (const t of npmTargets)
    cpSync('build/package/' + t.id + '/stage', dir + '/bin/' + t.npm, {
      recursive: true,
    });
  cpSync('LICENSE', dir + '/LICENSE');
  const logo = 'images/fasrite-128.png';
  cpSync(logo, dir + '/' + logo);
  const pkg = {
    name: 'fasrite',
    version,
    license: 'MIT',
    description: 'Faster native Azurite implementation',
    repository: {
      type: 'git',
      url: 'https://github.com/kekyo/fasrite.git',
    },
    files: ['fasrite.mjs', 'bin', logo],
    bin: { fasrite: 'fasrite.mjs' },
    engines: { node: '>=22' },
  };
  writeFileSync(dir + '/package.json', JSON.stringify(pkg, null, 2) + '\n');
  execFileSync(
    resolve('node_modules/.bin/screw-up'),
    [
      'pack',
      '--no-git-version-override',
      '--no-merge-files',
      '--readme',
      resolve('README_pack.md'),
      '--pack-destination',
      dest,
    ],
    { cwd: dir, stdio: 'inherit' }
  );
};
