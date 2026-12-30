// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { smoke } from './smoke.ts';

for (const file of process.argv.slice(2)) {
  const exe = resolve(file);
  const runner = process.env.QEMU_LD_PREFIX
    ? exe.includes('-arm64.')
      ? 'qemu-aarch64-static'
      : 'qemu-arm-static'
    : undefined;
  const options = runner ? [exe] : [];
  const root = mkdtempSync(join(tmpdir(), 'image with spaces '));
  try {
    if (process.env.APPIMAGE_NO_FUSE !== '1') {
      await smoke(exe, root, undefined, runner);
      assert.equal(
        spawnSync(runner ?? exe, [...options, '--invalid-option'], {
          cwd: root,
        }).status,
        1
      );
    }
    execFileSync(runner ?? exe, [...options, '--appimage-extract'], {
      cwd: root,
      stdio: 'ignore',
    });
    const cwd = join(root, 'application data');
    mkdirSync(cwd);
    await smoke(join(root, 'squashfs-root', 'AppRun'), cwd);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
