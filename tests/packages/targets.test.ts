// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { expect, test } from 'vitest';
import { select, targets, artifacts } from '../../packaging/targets.ts';

test('all outputs have a unique filename and a supported platform', () => {
  const files = artifacts(targets, '1.2.3');
  expect(new Set(files.map((f) => f.name)).size).toBe(31);
  expect(files).toHaveLength(31);
  for (const [format, count] of Object.entries({
    deb: 13,
    appimage: 4,
    nsis: 2,
    zip: 7,
    npm: 5,
  }))
    expect(files.filter((f) => f.format === format)).toHaveLength(count);
  for (const dist of ['trixie', 'noble', 'resolute']) {
    const arch = select('deb', 'linux', '', dist).map((t) => t.deb);
    expect(arch).toEqual([
      'amd64',
      'arm64',
      'armhf',
      'riscv64',
      ...(dist === 'trixie' ? ['i386'] : []),
    ]);
  }
  expect(select('image', '', '', '').map((t) => t.oci)).toEqual([
    'linux/amd64',
    'linux/arm64',
    'linux/arm/v7',
    'linux/riscv64',
  ]);
  expect(select('npm', '', '', '').map((t) => t.npm)).toEqual([
    'linux-x64',
    'linux-arm64',
    'win32-x64',
    'win32-ia32',
  ]);
  expect(
    artifacts(select('all', '', 'amd64', ''), '1.2.3')
      .map((f) => f.name)
      .sort()
  ).toEqual([
    '@fasrite-linux-x64-1.2.3.tgz',
    'fasrite-1.2.3-linux-amd64.AppImage',
    'fasrite-1.2.3-linux-amd64.zip',
    'fasrite-1.2.3.tgz',
    'fasrite-debian13-trixie_1.2.3_amd64.deb',
    'fasrite-ubuntu24.04-noble_1.2.3_amd64.deb',
    'fasrite-ubuntu26.04-resolute_1.2.3_amd64.deb',
  ]);
});
test('explicitly excluded targets are rejected', () => {
  for (const [format, os, cpu, dist] of [
    ['deb', 'linux', 'i686', 'noble'],
    ['all', '', 'i686', 'resolute'],
    ['appimage', '', 'riscv64', ''],
    ['npm', '', 'i686', ''],
    ['npm', '', 'armv7l', ''],
    ['npm', '', 'riscv64', ''],
    ['image', 'windows', '', ''],
    ['image', '', 'i686', ''],
    ['image', '', '386', ''],
    ['zip', 'windows', 'amd64', ''],
  ])
    expect(() => select(format, os, cpu, dist)).toThrow(/Unsupported target/);
});
