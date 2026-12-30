import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { isAbsolute, resolve } from 'node:path';

/** Start a native or cross-compiled test process.
 * @param args Native server arguments.
 * @returns Child with its startup stream.
 */
export const launchServer = (args: string[]) => {
  const wine = process.env.FASRITE_WINE === '1';
  const command = wine
    ? 'wine'
    : (process.env.FASRITE_BINARY ??
      resolve(import.meta.dirname, '../build/fasrite'));
  const argv = wine
    ? [
        resolve(import.meta.dirname, '../build/windows/fasrite.exe'),
        ...args.map((x) => (isAbsolute(x) ? 'Z:' + x : x)),
      ]
    : args;
  return spawn(command, argv, { stdio: ['ignore', 'pipe', 'inherit'] });
};

/**
 * Start a test server on loopback.
 * @param port Desired port or zero for an ephemeral port.
 * @param args Command-line options before the port option.
 * @returns Listening port and an asynchronous stop function.
 */
export const startServerAt = async (port: number, ...args: string[]) => {
  const child = launchServer([...args, '--port', String(port)]);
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
      stop: async () => {
        child.kill();
        await exited;
      },
    };
  } catch (error) {
    child.kill();
    throw error;
  }
};

/** Start a server on a kernel-assigned port.
 * @param args Server flags.
 * @returns Disposable server.
 */
export const startServer = (...args: string[]) => startServerAt(0, ...args);
