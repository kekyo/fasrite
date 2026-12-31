// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir, constants } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { smoke } from './smoke.ts';

const cwd = mkdtempSync(join(tmpdir(), 'fasrite-io-'));
const out = process.env.FASRITE_BUILD_DIR ?? 'build';
const binary = resolve(out, 'fasrite');
const filter = resolve(out, 'restrict');
const { EPERM, ENOSYS, EACCES, EMFILE, ENOMEM } = constants.errno;
const requireUring = process.env.REQUIRE_URING === '1';
try {
  const failures = [
    [EMFILE, 0],
    [ENOMEM, 0],
  ];
  // A successful probe must not hide descriptor exhaustion or a failed retry.
  if (requireUring) failures.push([EMFILE, 1024], [ENOMEM, 512]);
  for (const [code, minimum] of failures) {
    const result = spawnSync(
      filter,
      [String(code), '--min-entries', String(minimum), binary, '-l', 'absent'],
      { cwd, encoding: 'utf8', timeout: 5000 }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /io_uring/);
    assert(!existsSync(join(cwd, 'absent')));
  }
  const starts = [EPERM, ENOSYS, EACCES].map((code) => ({
    code,
    minimum: 0,
    expected: /I\/O: .*libuv.*io_uring/,
  }));
  if (requireUring)
    starts.push({
      code: ENOMEM,
      minimum: 1024,
      expected: /I\/O: io_uring .*512 entries/,
    });
  for (const { code, minimum, expected } of starts) {
    const path = join(cwd, String(code));
    const child = spawn(
      filter,
      [
        String(code),
        '--min-entries',
        String(minimum),
        binary,
        '--inMemoryPersistence',
        '-d',
        path,
        '--port',
        '0',
      ],
      { cwd, stdio: ['ignore', 'pipe', 'inherit'] }
    );
    const done = once(child, 'exit');
    try {
      const [line] = await Promise.race([once(child.stdout, 'data'), done]);
      assert.match(String(line), /Listening on/);
    } finally {
      child.kill();
      await done;
    }
    assert.match(readFileSync(path, 'utf8'), expected);
  }
  if (requireUring) {
    for (const write of [false, true]) {
      for (const policies of [
        [],
        ['periodic', 'group'],
        ['group', 'periodic'],
        ['periodic', 'strict'],
        ['strict', 'periodic'],
      ]) {
        const data = join(cwd, 'cross-' + write + '-' + policies.join('-'));
        mkdirSync(data);
        await smoke(binary, data, { filter, write, policies });
        const logs = readFileSync(join(data, 'debug.log'), 'utf8');
        assert.match(logs, /I\/O: io_uring/);
        assert.match(logs, /I\/O: POSIX \+ libuv/);
      }
    }
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
