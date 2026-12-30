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
  for (const file of readdirSync(obj).filter((f) => f.endsWith('.dll')))
    cpSync(obj + '/' + file, stage + '/' + file);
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

for (const t of builds) {
  await prepare(t);
  if (format === 'image') image(t);
}
