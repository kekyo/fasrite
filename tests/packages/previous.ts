// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { basename, resolve } from 'node:path';

const versionOf = (name: string) =>
  (name.endsWith('.deb')
    ? /_([^_]+)_/
    : /^fasrite-(.+)-(?:linux|windows)-/
  ).exec(name)?.[1];

/** Find the same deliverable in an optional earlier release.
 * @param path Current deb, AppImage or installer path.
 * @returns File and version to test before upgrading.
 */
export const previous = (path: string) => {
  const dir = process.env.PREVIOUS_DIST;
  if (!dir) return;
  const name = basename(path);
  const version = versionOf(name);
  assert(version, name);
  const matches = readdirSync(dir).filter((file) => {
    const old = versionOf(file);
    return old && file.replace(old, version) === name;
  });
  assert.equal(matches.length, 1, 'Expected one previous package for ' + name);
  const old = versionOf(matches[0])!;
  execFileSync('dpkg', ['--compare-versions', old, 'lt', version]);
  console.log('Upgrade', matches[0], 'to', name);
  return { file: resolve(dir, matches[0]), version: old };
};
