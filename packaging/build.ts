// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { runScriptOnceToText } from 'funcity';
import { pack } from './npm.ts';
import { inspectImages, recordRelease } from './release.ts';
import {
  artifacts,
  linuxBases,
  npmTargets,
  portableFormats,
  select,
  type Target,
} from './targets.ts';

const [, , goal, os, cpu, dist] = process.argv;
const format = goal.replace(/^package-/, '');
const builds = select(format, os, cpu, dist);
const jobs =
  '-j' + (process.env.PACKAGE_JOBS ?? Math.min(availableParallelism(), 10));
const [revision, changelogDate, manualDate] = execFileSync(
  'git',
  ['log', '-1', '--format=%H%n%cD%n%cs'],
  { encoding: 'utf8' }
)
  .trim()
  .split('\n');
const header = readFileSync('build/generated/version.h', 'utf8');
const version = header.match(/#define FASRITE_VERSION "(.+)"/)?.[1];
if (!version) throw Error('Missing generated version');

const run = (program: string, ...args: string[]) =>
  execFileSync(program, args, { stdio: 'inherit' });
const directory = (t: Target) => 'build/package/' + t.id;
const builder = (t: Target) => 'localhost/fasrite-build:' + t.id;
const inside = (t: Target, ...args: string[]) =>
  run(
    'podman',
    'run',
    '--rm',
    '--pull=never',
    '-v',
    process.cwd() + ':/src:ro',
    '-v',
    resolve(directory(t)) + ':/out',
    builder(t),
    ...args
  );

const stageLinux = (t: Target) => {
  if (t.os !== 'linux') throw Error('No Linux toolchain for ' + t.id);
  const triple = {
    amd64: 'x86_64-linux-gnu',
    arm64: 'aarch64-linux-gnu',
    armv7l: 'arm-linux-gnueabihf',
    riscv64: 'riscv64-linux-gnu',
    i686: 'i686-linux-gnu',
  }[t.cpu];
  const native = 'localhost/fasrite-build:' + t.dist + '-amd64';
  const base = linuxBases[t.dist];
  run(
    'podman',
    'build',
    '--layers',
    '--pull=missing',
    '-f',
    'packaging/Builderfile',
    '--build-arg',
    'BASE=docker.io/amd64/' + base,
    '-t',
    native,
    'packaging'
  );
  if (t.cpu !== 'amd64')
    run(
      'podman',
      'build',
      '--layers',
      '--pull=never',
      '-f',
      'packaging/Crossfile',
      '--build-arg',
      'BUILDER=' + native,
      '--build-arg',
      'ARCH=' + t.deb,
      '--build-arg',
      'TRIPLE=' + triple,
      '-t',
      builder(t),
      'packaging'
    );
  inside(
    t,
    'env',
    'PKG_CONFIG_LIBDIR=/usr/lib/' +
      triple.replace('i686', 'i386') +
      '/pkgconfig:/usr/share/pkgconfig',
    'make',
    jobs,
    'PREBUILT_VERSION=1',
    'OUT=/out',
    'all',
    ...(t.dist === 'trixie' ? ['/out/checksum', '/out/offset'] : []),
    ...(t.cpu === 'amd64'
      ? []
      : ['CC=' + triple + '-gcc', 'CXX=' + triple + '-g++']),
    'NATIVE_CPU=' +
      {
        amd64: 'x86_64',
        arm64: 'aarch64',
        armv7l: 'armv7l',
        i686: 'i686',
        riscv64: 'riscv64',
      }[t.cpu],
    'CHECK_LEVEL=--suppress=normalCheckLevelMaxBranches'
  );
  inside(t, 'bash', 'packaging/stage.sh', triple);
  // Cross-check ELF e_machine independently of the requested container platform.
  const machine = { amd64: 62, i686: 3, arm64: 183, armv7l: 40, riscv64: 243 }[
    t.cpu
  ];
  if (
    readFileSync(directory(t) + '/stage/fasrite').readUInt16LE(18) !== machine
  )
    throw Error('Incorrect ELF machine in ' + t.id);
  inside(
    t,
    'bash',
    '-ec',
    '[[ $(/out/stage/fasrite --version) == "fasrite $1 "* ]]',
    '--',
    version
  );
  if (t.dist === 'trixie')
    inside(t, 'bash', '-ec', 'cd /out && ./checksum --verify && ./offset');
};

const stageWindows = (t: Target, stage: string) => {
  const arch = t.cpu === 'x86' ? 'i686' : 'x86_64';
  const tools = arch + '-w64-mingw32-';
  const obj = directory(t) + '/obj';
  const cache =
    t.cpu === 'x86' ? 'build/cross-x86/mingw32' : 'build/cross/mingw64';
  run(
    'make',
    jobs,
    'PREBUILT_VERSION=1',
    'WIN_OUT=' + obj,
    'WIN_CPU=' + t.cpu,
    'windows-runtime'
  );
  run(
    tools + 'objcopy',
    '--only-keep-debug',
    obj + '/fasrite.exe',
    directory(t) + '/fasrite.debug'
  );
  run(tools + 'strip', '-o', stage + '/fasrite.exe', obj + '/fasrite.exe');
  // Follow actual PE imports so obsolete DLLs in an incremental build
  // directory cannot leak into a release.
  const system =
    /^(advapi32|bcrypt|crypt32|kernel32|msvcrt|mswsock|user32|ws2_32)\.dll$/i;
  const present = readdirSync(obj);
  const queue = new Set(['fasrite.exe']);
  for (const file of queue) {
    const info = execFileSync(tools + 'objdump', ['-p', obj + '/' + file], {
      encoding: 'utf8',
      maxBuffer: 16 << 20,
    });
    if (
      !info.includes('file format pei-' + (t.cpu === 'x86' ? 'i386' : 'x86-64'))
    )
      throw Error('Incorrect machine type in ' + file);
    for (const [, dll] of info.matchAll(/DLL Name: (\S+)/gi)) {
      if (system.test(dll)) continue;
      const match = present.find((f) => f.toLowerCase() === dll.toLowerCase());
      if (!match) throw Error('Missing DLL ' + dll + ' for ' + file);
      if (!queue.has(match)) cpSync(obj + '/' + match, stage + '/' + match);
      queue.add(match);
    }
  }
  cpSync(cache + '/share/licenses', stage + '/licenses', { recursive: true });
  for (const name of ['gcc-mingw-w64-base', 'mingw-w64-common'])
    cpSync(
      '/usr/share/doc/' + name + '/copyright',
      stage + '/licenses/' + name
    );
};

const render = async (name: string, values: Record<string, string>) => {
  const sourceId = 'packaging/' + name + '.in';
  const output = await runScriptOnceToText(readFileSync(sourceId, 'utf8'), {
    variables: new Map(Object.entries(values)),
    sourceId,
  });
  if (!output) throw Error('Cannot render ' + sourceId);
  return output;
};

const notice = (target: string, licenseFile: string) =>
  render('NOTICE', { version, revision, target, licenseFile });

const stageLicenses = async (stage: string, target: string) => {
  mkdirSync(stage + '/licenses', { recursive: true });
  cpSync('LICENSE', stage + '/LICENSE');
  writeFileSync(stage + '/NOTICE', await notice(target, 'LICENSE'));
  for (const file of [
    'cardio/LICENSE',
    'llhttp/LICENSE',
    'llhttp/LICENSE-MIT',
    'json/LICENSE.MIT',
  ])
    cpSync('deps/' + file, stage + '/licenses/' + file.replace('/', '-'));
};

const prepare = async (t: Target) => {
  const stage = directory(t) + '/stage';
  rmSync(stage, { recursive: true, force: true });
  await stageLicenses(stage, t.id);
  if (t.os === 'windows') stageWindows(t, stage);
  else stageLinux(t);
};

const image = async (t: Target) => {
  if (!t.oci) throw Error('No image for ' + t.id);
  const target = 'alpine-' + t.cpu;
  const context = 'build/package/' + target;
  rmSync(context, { recursive: true, force: true });
  mkdirSync(context + '/bin', { recursive: true });
  await stageLicenses(context + '/stage', target);
  // Keep the musl build independent of the glibc stage and host build outputs.
  for (const path of [
    'Makefile',
    'build/generated/version.h',
    'src',
    'deps/cardio/include',
    'deps/json/single_include',
    'deps/llhttp/include',
    'deps/llhttp/src',
    'benchmarks/checksum.cpp',
    'tests/packages/offset.cpp',
  ])
    cpSync(path, context + '/source/' + path, { recursive: true });
  for (const name of [
    'azurite',
    'azurite-blob',
    'azurite-queue',
    'azurite-table',
  ])
    cpSync('packaging/azurite', context + '/bin/' + name);
  run(
    'podman',
    'build',
    '--platform',
    t.oci,
    '--layers',
    '--pull=missing',
    '-f',
    'packaging/Containerfile',
    '--build-arg',
    'JOBS=' + jobs,
    '--build-arg',
    'VERSION=' + version,
    '--build-arg',
    'REVISION=' + revision,
    '-t',
    'localhost/fasrite:' + version + '-' + t.cpu,
    ...(builds.filter((b) => b.oci && b.formats.includes('image')).length === 1
      ? ['-t', 'localhost/fasrite:dev']
      : []),
    context
  );
};

const manifest = (images: Target[]) => {
  const tag = 'localhost/fasrite:' + version;
  if (spawnSync('podman', ['manifest', 'exists', tag]).status === 0)
    run('podman', 'manifest', 'rm', tag);
  run('podman', 'manifest', 'create', tag);
  for (const t of images) {
    const [os, arch, variant] = t.oci!.split('/');
    run(
      'podman',
      'manifest',
      'add',
      '--os',
      os,
      '--arch',
      arch,
      ...(variant ? ['--variant', variant] : []),
      tag,
      'containers-storage:' + tag + '-' + t.cpu
    );
  }
  run('podman', 'tag', tag, 'localhost/fasrite:dev');
};

const destination = resolve('artifacts');
const distDir =
  format === 'all' ? mkdtempSync(resolve('build/release-')) : destination;
mkdirSync(distDir, { recursive: true });
const expected = artifacts(builds, version);
const outputFile = (t: Target, kind: string) => {
  const item = expected.find((f) => f.target === t && f.format === kind);
  if (!item) throw Error('Unexpected ' + kind + ' for ' + t.id);
  return distDir + '/' + item.name;
};
const portable = (t: Target) => {
  const archive = outputFile(t, portableFormats[t.os]);
  const base = basename(archive, t.os === 'linux' ? '.tar.gz' : '.zip');
  const root = directory(t) + '/portable';
  rmSync(root, { recursive: true, force: true });
  cpSync(directory(t) + '/stage', root + '/' + base, { recursive: true });
  rmSync(archive, { force: true });
  if (t.os === 'linux')
    execFileSync(
      'tar',
      ['--owner=0', '--group=0', '--numeric-owner', '-czf', archive, base],
      { cwd: root }
    );
  else execFileSync('zip', ['-q', '-X', '-r', archive, base], { cwd: root });
};

const deb = async (t: Target) => {
  if (!t.deb) throw Error('No deb for ' + t.id);
  const dir = directory(t);
  rmSync(dir + '/deb', { recursive: true, force: true });
  writeFileSync(dir + '/NOTICE', await notice(t.id, 'copyright'));
  writeFileSync(
    dir + '/changelog',
    await render('changelog', {
      version,
      revision,
      dist: t.dist,
      date: changelogDate,
    })
  );
  writeFileSync(
    dir + '/fasrite.1',
    await render('fasrite.1', { version, date: manualDate })
  );
  inside(t, 'bash', 'packaging/deb.sh', t.deb);
  const dependencies = readFileSync(dir + '/shlibs', 'utf8').match(
    /^shlibs:Depends=(.+)$/m
  )?.[1];
  if (!dependencies) throw Error('Cannot resolve dependencies in ' + t.id);
  writeFileSync(
    dir + '/deb/DEBIAN/control',
    await render('control', { version, arch: t.deb, dependencies })
  );
  run(
    'dpkg-deb',
    '--root-owner-group',
    '--build',
    dir + '/deb',
    outputFile(t, 'deb')
  );
};

const appimage = (t: Target) => {
  if (!t.arch) throw Error('No AppImage for ' + t.id);
  const root = directory(t) + '/AppDir';
  rmSync(root, { recursive: true, force: true });
  cpSync(directory(t) + '/stage', root + '/usr/bin', { recursive: true });
  run('bash', 'packaging/appimage.sh', t.arch, root, outputFile(t, 'appimage'));
};

const nsis = async (t: Target) => {
  const stage = resolve(directory(t), 'stage');
  const entries = readdirSync(stage, { recursive: true, withFileTypes: true });
  const cleanup = entries
    .map((entry) => {
      const file = resolve(entry.parentPath, entry.name)
        .slice(stage.length + 1)
        .replaceAll('/', '\\');
      return (
        '  ' +
        (entry.isDirectory() ? 'RMDir' : 'Delete') +
        ' "$INSTDIR\\' +
        file +
        '"'
      );
    })
    .reverse()
    .join('\n');
  const script = directory(t) + '/installer.nsi';
  const output = outputFile(t, 'nsis');
  writeFileSync(
    script,
    await render('installer.nsi', {
      version,
      cpu: t.cpu,
      stage,
      output,
      cleanup,
    })
  );
  run('makensis', '-WX', script);
};

const selected = (t: Target, kind: string) =>
  (format === 'all' || format === kind) && t.formats.includes(kind);
try {
  for (const t of builds) {
    if (format !== 'image') await prepare(t);
    if (selected(t, 'image')) await image(t);
    if (selected(t, portableFormats[t.os])) portable(t);
    if (selected(t, 'nsis')) await nsis(t);
    if (selected(t, 'appimage')) appimage(t);
    if (selected(t, 'deb')) await deb(t);
  }
  if (builds.some((t) => selected(t, 'npm'))) {
    // OS and CPU filters must never produce an incomplete archive under the same name.
    for (const t of npmTargets) if (!builds.includes(t)) await prepare(t);
    await pack(version, distDir);
  }
  const images = builds.filter((t) => selected(t, 'image'));
  if (images.length > 1) manifest(images);
  const refs = inspectImages(images, version, revision);
  if (format === 'all') {
    if (readFileSync('build/generated/version.h', 'utf8') !== header)
      throw Error('Version changed during packaging');
    recordRelease(distDir, builds, version, revision, refs);
    rmSync(destination, { recursive: true, force: true });
    renameSync(distDir, destination);
  }
} finally {
  if (distDir !== destination)
    rmSync(distDir, { recursive: true, force: true });
}
