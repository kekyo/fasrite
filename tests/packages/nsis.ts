// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { previous } from './previous.ts';
import { smoke } from './smoke.ts';

const base = mkdtempSync(resolve('build/package/installer-'));
process.env.WINEPREFIX = base + '/wine';
process.env.WINEDEBUG = '-all';
const wine = (...args: string[]) =>
  execFileSync('wine', args, { encoding: 'utf8', timeout: 60000 }).trim();
const registry = String.raw`HKCU\Environment`;
const path = () =>
  wine('reg', 'query', registry, '/v', 'Path')
    .split(/REG_(?:EXPAND_)?SZ\s+/)
    .at(-1);
const setPath = (value: string) =>
  wine(
    'reg',
    'add',
    registry,
    '/v',
    'Path',
    '/t',
    'REG_EXPAND_SZ',
    '/d',
    value,
    '/f'
  );
try {
  mkdirSync(process.env.WINEPREFIX + '/drive_c/windows/system32', {
    recursive: true,
  });
  execFileSync('wineserver', ['-p60'], { stdio: 'ignore' });
  execFileSync('wineboot', ['--init'], { stdio: 'ignore' });
  for (const file of process.argv.slice(2)) {
    const dir = base + '/installed programs';
    const dest = 'Z:' + dir.replaceAll('/', '\\');
    // NSIS parses /D= and _?= as unquoted tails, including spaces.
    const batch = base + '/install.cmd';
    const invoke = (program: string, flag: string) => {
      writeFileSync(
        batch,
        '@echo off\r\n"Z:' +
          program.replaceAll('/', '\\') +
          '" /S ' +
          flag +
          dest +
          '\r\n'
      );
      wine('cmd.exe', '/d', '/c', 'Z:' + batch.replaceAll('/', '\\'));
    };
    const old = previous(file);
    const original = 'C:\\User tools;' + dest + '-other';
    for (const already of [false, true]) {
      const before = already ? original + ';' + dest : original;
      setPath(before);
      const install = (program: string) => {
        invoke(program, '/D=');
        assert.equal(
          path()
            ?.split(';')
            .filter((entry) => entry === dest).length,
          1,
          JSON.stringify({ dest, path: path() })
        );
      };
      install(old?.file ?? resolve(file));
      const version =
        old?.version ??
        readFileSync('build/generated/version.h', 'utf8').match(
          /#define FASRITE_VERSION "(.+)"/
        )![1];
      await smoke(
        join(dir, 'fasrite.exe'),
        mkdtempSync(base + '/workspace '),
        undefined,
        undefined,
        {
          version,
          install: () => install(resolve(file)),
        }
      );
      writeFileSync(join(dir, 'user.txt'), 'keep');
      invoke(join(dir, 'Uninstall.exe'), '_?=');
      assert.equal(path(), before);
      assert(!existsSync(join(dir, 'fasrite.exe')));
      assert.equal(readFileSync(join(dir, 'user.txt'), 'utf8'), 'keep');
    }
  }
} finally {
  execFileSync('wineserver', ['-k']);
  execFileSync('wineserver', ['-w']);
  rmSync(base, { recursive: true, force: true });
}
