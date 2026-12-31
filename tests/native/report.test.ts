// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { expect, test } from 'vitest';
import { verifiedTarget } from '../compatibility/runner/registration.ts';

test.skipIf(process.env.FASRITE_WINE === '1')(
  'an exiting fixture closes a server even when its cleanup hook was missed',
  async () => {
    const owner = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { startServer } from './tests/server.ts';
    const server = await startServer();
    console.log(server.port, server.pid);
    process.stdin.once('data', () => process.exit(1));
  `,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] }
    );
    const exited = once(owner, 'exit');
    const lines = createInterface({ input: owner.stdout });
    const [line] = await once(lines, 'line');
    const [port, pid] = line.split(' ').map(Number);
    const socket = connect(port, '127.0.0.1');
    let timeout: NodeJS.Timeout | undefined;
    try {
      await once(socket, 'connect');
      const closed = once(socket, 'close');
      owner.stdin.end('exit');
      expect((await exited)[0]).toBe(1);
      await Promise.race([
        closed,
        new Promise((_, reject) => {
          timeout = setTimeout(
            () => reject(Error('Fixture listener survived')),
            1500
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
      if (!socket.destroyed) process.kill(pid);
      socket.destroy();
      owner.kill();
      await exited;
    }
  }
);

test('official results require evidence of the selected native operation', () => {
  expect(verifiedTarget('blob/conditions', ['headers'], 170)).toBe(false);
  expect(verifiedTarget('blob/conditions', ['headers', 'read'], 170)).toBe(
    true
  );
  expect(verifiedTarget('blob/conditions', [], 17)).toBe(false);
  expect(verifiedTarget('table/unit/serialization.unit', ['decode'], 22)).toBe(
    false
  );
  expect(verifiedTarget('table/unit/serialization.unit', ['encode'], 22)).toBe(
    true
  );
});

test('a page or append case requires its own operation', () => {
  expect(
    verifiedTarget('blob/handlers/AppendBlobHandler', ['createAppend'], 111)
  ).toBe(true);
  expect(
    verifiedTarget('blob/handlers/AppendBlobHandler', ['createAppend'], 161)
  ).toBe(false);
  expect(
    verifiedTarget('blob/handlers/PageBlobRangesManager', ['pageRanges'], 6)
  ).toBe(true);
});
