// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { testPath, traceChild } from './paths.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { isAbsolute, resolve } from 'node:path';

/** Start a native or cross-compiled test process.
 * @param args Native server arguments.
 * @param accounts Optional account definitions for this fixture.
 * @returns Child with its startup stream.
 */
export const launchServer = (args: string[], accounts?: string) => {
  if (
    !args.some(
      (x) =>
        x === '-l' ||
        x === '--location' ||
        x.startsWith('--location=') ||
        x === '--inMemoryPersistence' ||
        x === '--accountStorePath'
    )
  )
    args = [...args, '--inMemoryPersistence'];
  if (!args.some((x) => ['-s', '--silent', '--accessLog'].includes(x)))
    args = [...args, '--silent'];
  const wine = process.env.FASRITE_WINE === '1';
  const command = wine
    ? 'wine'
    : (process.env.FASRITE_BINARY ?? testPath('fasrite'));
  const argv = wine
    ? [
        resolve(import.meta.dirname, '../build/windows/fasrite.exe'),
        ...args.map((x) => (isAbsolute(x) ? 'Z:' + x : x)),
      ]
    : args;
  const child = spawn(command, argv, {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, AZURITE_ACCOUNTS: accounts },
  });
  traceChild(child);
  // Mocha may exit after a failed assertion before an inner store's close().
  // An exit handler must synchronously signal the child; it cannot await it.
  const stop = () => {
    child.kill();
  };
  process.once('exit', stop);
  child.once('close', () => process.off('exit', stop));
  return child;
};

/**
 * Start a test server on loopback.
 * @param port Desired port or zero for an ephemeral port.
 * @param accounts Optional account definitions.
 * @param args Command-line options before the port option.
 * @returns Listening port and an asynchronous stop function.
 */
export const startConfiguredServerAt = async (
  port: number,
  accounts: string | undefined,
  ...args: string[]
) => {
  const child = launchServer([...args, '--port', String(port)], accounts);
  const exited = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  try {
    const ready = once(lines, 'line');
    const [line] = await Promise.race([ready, exited]);
    const match = /^Listening on 127\.0\.0\.1:(\d+)$/.exec(String(line));
    if (!match) throw new Error('Server startup failed: ' + line);
    return {
      port: Number(match[1]),
      pid: child.pid!,
      exitCode: () => child.exitCode,
      running: () => child.exitCode === null && child.signalCode === null,
      stop: async () => {
        const requested = child.kill();
        const [code] = await exited;
        if (
          requested &&
          process.platform !== 'win32' &&
          process.env.FASRITE_WINE !== '1' &&
          code !== 0
        )
          throw Error('Server did not shut down cleanly (exit ' + code + ')');
      },
    };
  } catch (error) {
    child.kill();
    throw error;
  }
};

/** Start a server with the default development account.
 * @param port Desired port or zero for an ephemeral port.
 * @param args Additional server flags.
 * @returns Disposable server.
 */
export const startServerAt = (port: number, ...args: string[]) =>
  startConfiguredServerAt(port, undefined, ...args);

/** Start a server on a kernel-assigned port.
 * @param args Server flags.
 * @returns Disposable server.
 */
export const startServer = (...args: string[]) => startServerAt(0, ...args);
