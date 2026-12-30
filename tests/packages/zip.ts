// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { smoke } from './smoke.ts';

for (const archive of process.argv.slice(2)) {
  const cwd = mkdtempSync(join(tmpdir(), 'portable test '));
  try {
    const moved = join(cwd, 'installed software');
    execFileSync('unzip', ['-q', archive, '-d', cwd]);
    const [dir] = readdirSync(cwd);
    renameSync(join(cwd, dir), moved);
    await smoke(
      join(moved, archive.includes('-windows-') ? 'fasrite.exe' : 'fasrite'),
      cwd
    );
    // A second instance uses TLS and the default workspace in the caller's cwd.
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem',
      ],
      { cwd, stdio: 'ignore' }
    );
    const win = archive.includes('-windows-');
    const child = spawn(
      win ? 'wine' : join(moved, 'fasrite'),
      [
        ...(win ? [join(moved, 'fasrite.exe')] : []),
        '--port',
        '0',
        '--cert',
        'cert.pem',
        '--key',
        'key.pem',
        '-s',
      ],
      {
        cwd,
        stdio: ['ignore', 'pipe', 'inherit'],
        env: { ...process.env, WINEDEBUG: '-all' },
      }
    );
    const done = once(child, 'exit');
    try {
      const [line] = await Promise.race([once(child.stdout, 'data'), done]);
      const port = String(line).match(/Listening on 127\.0\.0\.1:(\d+)/)?.[1];
      if (!port) throw Error('TLS listener failed');
      execFileSync(
        'curl',
        [
          '--silent',
          '--show-error',
          '--cacert',
          'cert.pem',
          'https://127.0.0.1:' + port + '/',
        ],
        { cwd }
      );
      readdirSync(join(cwd, 'blob'));
    } finally {
      child.kill();
      await done;
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
