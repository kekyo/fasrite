// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { expect, test } from 'vitest';
import { select, targets, artifacts } from '../../packaging/targets.ts';

test('all outputs have a unique filename and a supported platform', () => {
  const files = artifacts(targets, '1.2.3');
  expect(new Set(files.map((f) => f.name)).size).toBe(27);
  expect(files).toHaveLength(27);
  for (const [format, count] of Object.entries({
    deb: 13,
    appimage: 4,
    nsis: 2,
    'tar-gz': 5,
    zip: 2,
    npm: 1,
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
    'fasrite-1.2.3-debian-trixie-amd64.deb',
    'fasrite-1.2.3-linux-amd64.AppImage',
    'fasrite-1.2.3-linux-amd64.tar.gz',
    'fasrite-1.2.3-ubuntu-24.04-amd64.deb',
    'fasrite-1.2.3-ubuntu-26.04-amd64.deb',
    'fasrite-1.2.3.tgz',
  ]);
});

test('portable archives use the native format for each OS', () => {
  const names = (format: string) =>
    artifacts(select(format, '', '', ''), '1.2.3')
      .filter((f) => f.format === format)
      .map((f) => f.name);
  expect(names('tar-gz')).toEqual(
    ['amd64', 'arm64', 'armv7l', 'riscv64', 'i686'].map(
      (cpu) => 'fasrite-1.2.3-linux-' + cpu + '.tar.gz'
    )
  );
  expect(names('zip')).toEqual([
    'fasrite-1.2.3-windows-x86_64.zip',
    'fasrite-1.2.3-windows-x86.zip',
  ]);
});

test('npm produces one archive for every supported selection', () => {
  const available = select('npm', '', '', '');
  for (const builds of [available, ...available.map((t) => [t])])
    expect(
      artifacts(builds, '1.2.3').filter((f) => f.format === 'npm')
    ).toEqual([{ name: 'fasrite-1.2.3.tgz', format: 'npm', target: null }]);
});

test('deb filenames identify the release and Debian architecture', () => {
  const names = artifacts(targets, '1.2.3')
    .filter((f) => f.format === 'deb')
    .map((f) => f.name)
    .sort();
  const expected = ['debian-trixie', 'ubuntu-24.04', 'ubuntu-26.04'].flatMap(
    (release) =>
      [
        'amd64',
        'arm64',
        'armhf',
        'riscv64',
        ...(release === 'debian-trixie' ? ['i386'] : []),
      ].map((arch) => 'fasrite-1.2.3-' + release + '-' + arch + '.deb')
  );
  expect(names).toEqual(expected.sort());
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
    ['zip', 'linux', '', ''],
    ['tar-gz', 'windows', '', ''],
  ])
    expect(() => select(format, os, cpu, dist)).toThrow(/Unsupported target/);
});
