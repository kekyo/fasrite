// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { afterAll, beforeAll, test, expect } from 'vitest';
import { connect } from 'node:net';
import { once } from 'node:events';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../server.ts';

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  server = await startServer('--echo');
});
afterAll(async () => {
  await server?.stop();
});

const post = 'POST /echo HTTP/1.1\r\nHost: localhost\r\n';
const last = 'Connection: close\r\n\r\n';
const exchange = async (...parts: string[]) => {
  const socket = connect(server.port, '127.0.0.1');
  let reply = '';
  socket.on('data', (data) => {
    reply += data;
  });
  const end = once(socket, 'end');
  for (const part of parts) {
    socket.write(part);
    await setImmediate();
  }
  await end;
  return reply;
};

test('receives split headers and body', async () => {
  const reply = await exchange(
    'POS',
    'T / HTTP/1.1\r\nHost: x\r\nCont',
    'ent-Length: 7\r\n' + last + 'abc',
    'defg'
  );
  expect(reply).toMatch(/^HTTP\/1.1 200 OK/);
  expect(reply.endsWith('\r\n\r\nabcdefg')).toBe(true);
});
test('decodes chunks, including split delimiters and trailers', async () => {
  const reply = await exchange(
    post + 'Transfer-Encoding: chunked\r\n' + last + '2\r',
    '\nAB\r\n3\r\nCDE\r\n0\r\nX-End: yes\r\n\r\n'
  );
  expect(reply.endsWith('\r\n\r\nABCDE')).toBe(true);
});
test('replies with 100 before client sends the body', async () => {
  const socket = connect(server.port, '127.0.0.1');
  socket.write(post + 'Expect: 100-continue\r\nContent-Length: 4\r\n' + last);
  expect(String((await once(socket, 'data'))[0])).toBe(
    'HTTP/1.1 100 Continue\r\n\r\n'
  );
  socket.write('body');
  let reply = '';
  for await (const data of socket) reply += data;
  expect(reply.endsWith('\r\n\r\nbody')).toBe(true);
});
test('retains pipelined requests including empty messages', async () => {
  const reply = await exchange(
    post +
      'Content-Length: 1\r\n\r\nx' +
      post +
      '\r\n' +
      post +
      'Content-Length: 1\r\n' +
      last +
      'y'
  );
  expect(reply.match(/HTTP\/1.1 200 OK/g)).toHaveLength(3);
  expect(reply).toContain('\r\n\r\nxHTTP');
  expect(reply.endsWith('\r\n\r\ny')).toBe(true);
});
test('rejects ambiguous length and oversized headers', async () => {
  expect(
    await exchange(
      post + 'Content-Length: 0\r\nTransfer-Encoding: chunked\r\n' + last
    )
  ).toMatch(/^HTTP\/1.1 400/);
  expect(
    await exchange(post + 'X-Large: ' + 'a'.repeat(67000) + '\r\n' + last)
  ).toMatch(/^HTTP\/1.1 431/);
});
test('disconnect does not interrupt concurrent transfers', async () => {
  const socket = connect(server.port, '127.0.0.1');
  socket.end(post + 'Content-Length: 1000\r\n\r\nincomplete');
  const data = 'x'.repeat(256 * 1024);
  const replies = await Promise.all(
    Array.from({ length: 12 }, () =>
      exchange(post + 'Content-Length: ' + data.length + '\r\n' + last + data)
    )
  );
  for (const reply of replies)
    expect(reply.endsWith('\r\n\r\n' + data)).toBe(true);
});

test('idle expiry allows reuse just after the advertised five seconds', async () => {
  const idle = connect(server.port, '127.0.0.1');
  const reused = connect(server.port, '127.0.0.1');
  try {
    await Promise.all(
      [idle, reused].map(async (socket) => {
        socket.write(post + 'Content-Length: 0\r\n\r\n');
        let header = '';
        while (!header.includes('\r\n\r\n'))
          header += (await once(socket, 'data'))[0];
        expect(header).toContain('Keep-Alive: timeout=5\r\n');
      })
    );
    const expired = once(idle, 'end');
    await delay(5250);
    expect(reused.readableEnded).toBe(false);
    reused.write(post + 'Content-Length: 4\r\n' + last + 'bo');
    // One socket stays idle. The other is now transferring a body.
    await expired;
    reused.write('dy');
    let reply = '';
    for await (const data of reused) reply += data;
    expect(reply.endsWith('\r\n\r\nbody')).toBe(true);
  } finally {
    idle.destroy();
    reused.destroy();
  }
});
