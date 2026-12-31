// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectRemoteAgent } from 'agent-rover';

const work = 'build/rover/';
const archive = await readFile(work + 'windows.zip');
const hash = createHash('sha256').update(archive).digest('hex');
assert.equal(hash, await readFile(work + 'windows.zip.sha256', 'utf8'));
const stop = new AbortController();
const interrupt = () => stop.abort();
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
const codeOf = (error: unknown) =>
  error instanceof Error && 'code' in error ? String(error.code) : 'FAILED';
const connect = async () => {
  for (;;) {
    stop.signal.throwIfAborted();
    try {
      return await connectRemoteAgent({
        section: 'win11',
        retry: false,
        timeoutMs: 240000,
      });
    } catch (error) {
      if (codeOf(error) !== 'AGENT_BUSY') throw error;
      console.log('win11 busy, retrying in 10 seconds');
      await delay(10000, undefined, { signal: stop.signal });
    }
  }
};
let step = 'connect';
let cleanup = 'not started';
const run = async () => {
  const agent = await connect();
  try {
    assert.equal((await agent.capabilities()).platform, 'windows');
    step = 'create workspace';
    const dir = await agent.files.mkdtemp();
    cleanup = 'pending';
    const path = (name: string) => win32.join(dir, name);
    const command = async (
      name: string,
      executable: string,
      args: string[],
      timeoutMs: number
    ) => {
      const disposing = name === 'cleanup';
      if (!disposing) {
        step = name;
        stop.signal.throwIfAborted();
      }
      const child = await agent.processes.launchManaged({
        path: executable,
        arguments: args,
        workingDirectory: dir,
        createNoWindow: true,
        captureStdout: true,
        captureStderr: true,
        killTreeOnRelease: true,
      });
      let cancel = () => {};
      try {
        const interrupted = new Promise<never>((_, reject) => {
          cancel = () => reject(new Error('Interrupted'));
          if (!disposing)
            stop.signal.addEventListener('abort', cancel, { once: true });
        });
        if (!disposing) stop.signal.throwIfAborted();
        const status = await Promise.race([
          child.waitForExit({ timeoutMs }),
          interrupted,
        ]);
        const redact = (s: string) =>
          s
            .replaceAll(dir, '<workdir>')
            .replaceAll(dir.replaceAll('\\', '/'), '<workdir>');
        const stdout = redact(await child.stdoutText());
        const stderr = redact(await child.stderrText());
        await writeFile(work + name + '.log', stdout + '\n' + stderr);
        console.log(name, 'exit', status.root.exitCode);
        assert.equal(status.root.exitCode, 0);
        if (
          /(?:AssertionError|UnhandledPromiseRejection|FATAL ERROR|AddressSanitizer|runtime error:)/i.test(
            stderr
          )
        )
          throw new Error('Unexpected diagnostics');
        return stdout;
      } finally {
        stop.signal.removeEventListener('abort', cancel);
        await child.releaseAsync();
      }
    };
    try {
      await writeFile(work + 'workspace.txt', dir, { mode: 0o600 });
      step = 'upload';
      const parts: string[] = [];
      console.log('Uploading', archive.length, 'bytes to win11');
      for (let pos = 0; pos < archive.length; pos += 4 << 20) {
        stop.signal.throwIfAborted();
        const part = 'part' + parts.length;
        await agent.files.writeFile(
          path(part),
          archive.subarray(pos, pos + (4 << 20))
        );
        parts.push(part);
      }
      await command(
        'assemble',
        'cmd.exe',
        ['/d', '/c', 'copy', '/b', parts.join('+'), 'case.zip'],
        30000
      );
      const digest = await command(
        'digest',
        'certutil.exe',
        ['-hashfile', 'case.zip', 'SHA256'],
        60000
      );
      assert(digest.toLowerCase().replaceAll(' ', '').includes(hash));
      await command('extract', 'tar.exe', ['-xf', 'case.zip'], 240000);
      const node = path('node.exe');
      console.log(
        await command('verify', node, ['tests/rover/verify.ts'], 240000)
      );
      console.log(
        await command(
          'simd',
          path('build/windows/checksum.exe'),
          ['--verify'],
          30000
        )
      );
      if (process.env.DISTRIBUTIONS === '1') {
        console.log(
          await command(
            'distributions',
            node,
            ['tests/rover/packages.ts'],
            420000
          )
        );
      }
      return await command(
        'windows',
        node,
        ['tests/compatibility/runner/windows.ts'],
        420000
      );
    } finally {
      cleanup = 'incomplete';
      try {
        // Node supports the deep paths in the Azurite dependency tree.
        if (await agent.files.exists(path('node.exe')))
          await command(
            'cleanup',
            path('node.exe'),
            [
              '-e',
              'require("node:fs").rmSync("deps",{recursive:true,force:true,maxRetries:4})',
            ],
            180000
          );
      } finally {
        await agent.files.remove(dir, {
          recursive: true,
          onLockedFile: 'retry',
          timeoutMs: 190000,
          onReadOnly: 'clear',
        });
        cleanup = 'complete';
        await rm(work + 'workspace.txt', { force: true });
      }
    }
  } finally {
    agent.release();
  }
};
try {
  const stdout = await run();
  step = 'validate results';
  const counts = Array.from(stdout.matchAll(/(\d+) passing/g), (m) =>
    Number(m[1])
  );
  assert.deepEqual(counts, [49, 3, 91, 9, 15, 91, 9, 15]);
  assert.doesNotMatch(stdout, /\d+ pending|\d+ failing/);
  assert.match(stdout, /CLI arguments passed/);
  assert.match(
    stdout,
    /Console Ctrl\+C and multiple accounts restored successfully/
  );
  assert.match(stdout, /Winsock reset and subsequent request passed/);
  assert.match(stdout, /IOCP disconnect, new download and restart passed/);
  assert.equal(stdout.match(/passed, restored/g)?.length, 4);
  assert.equal(stdout.match(/recovery passed/g)?.length, 4);
  console.log(
    'win11 passed 282 official tests, Winsock, IOCP and 8 recovery tests'
  );
} catch (error) {
  // The original transport message may include endpoint information.
  console.error(
    'win11',
    step,
    codeOf(error),
    'cleanup',
    cleanup,
    'see',
    work + '*.log'
  );
  process.exitCode = 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
