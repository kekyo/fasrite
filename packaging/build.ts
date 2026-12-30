// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { runScriptOnceToText } from 'funcity';
import { select, type Target } from './targets.ts';

const [, , goal, os, cpu, dist] = process.argv;
const format = goal.replace(/^package-/, '');
const builds = select(format, os, cpu, dist);
const jobs =
  '-j' + (process.env.PACKAGE_JOBS ?? Math.min(availableParallelism(), 10));
const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();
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
  if (t.cpu !== 'amd64') throw Error('No cross toolchain for ' + t.cpu);
  const base = {
    trixie: 'debian:trixie',
    noble: 'ubuntu:24.04',
    resolute: 'ubuntu:26.04',
  }[t.dist];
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
    builder(t),
    'packaging'
  );
  inside(
    t,
    'make',
    jobs,
    'PREBUILT_VERSION=1',
    'OUT=/out',
    'CPPCHECK=cppcheck',
    'CHECK_LEVEL=--suppress=normalCheckLevelMaxBranches'
  );
  inside(t, 'bash', 'packaging/stage.sh');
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

const prepare = async (t: Target) => {
  const stage = directory(t) + '/stage';
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage + '/licenses', { recursive: true });
  if (t.os === 'windows') stageWindows(t, stage);
  else stageLinux(t);
  cpSync('LICENSE', stage + '/LICENSE');
  for (const file of [
    'cardio/LICENSE',
    'llhttp/LICENSE',
    'llhttp/LICENSE-MIT',
    'json/LICENSE.MIT',
  ])
    cpSync('deps/' + file, stage + '/licenses/' + file.replace('/', '-'));
  const variables = new Map(
    Object.entries({ version, revision, target: t.id })
  );
  const notice = await runScriptOnceToText(
    readFileSync('packaging/NOTICE.in', 'utf8'),
    { variables, sourceId: 'packaging/NOTICE.in' }
  );
  if (!notice) throw Error('Cannot render NOTICE');
  writeFileSync(stage + '/NOTICE', notice);
};

const image = (t: Target) => {
  if (!t.oci) throw Error('No image for ' + t.id);
  const context = directory(t) + '/image';
  rmSync(context, { recursive: true, force: true });
  mkdirSync(context + '/bin', { recursive: true });
  cpSync(directory(t) + '/stage', context + '/stage', { recursive: true });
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
    '--pull=missing',
    '-f',
    'packaging/Containerfile',
    '--build-arg',
    'VERSION=' + version,
    '--build-arg',
    'REVISION=' + revision,
    '-t',
    'localhost/fasrite:' + version + '-' + t.cpu,
    '-t',
    'localhost/fasrite:dev',
    context
  );
};

const distDir = resolve('build/dist');
mkdirSync(distDir, { recursive: true });
const stem = (t: Target) => ['fasrite', version, t.os, t.cpu].join('-');
const zip = (t: Target) => {
  const base = stem(t);
  const root = directory(t) + '/portable';
  rmSync(root, { recursive: true, force: true });
  cpSync(directory(t) + '/stage', root + '/' + base, { recursive: true });
  const archive = distDir + '/' + base + '.zip';
  rmSync(archive, { force: true });
  execFileSync('zip', ['-q', '-X', '-r', archive, base], { cwd: root });
};

for (const t of builds) {
  await prepare(t);
  if (format === 'image') image(t);
  if (format === 'zip') zip(t);
}
