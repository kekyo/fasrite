// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../tests/server.ts';
import { sample, ticks } from './suite.ts';

const measure = async (count: number, bytes: number) => {
  if (
    ![count, repeats, bytes].every(Number.isSafeInteger) ||
    count < 1 ||
    repeats < 1 ||
    bytes < 0 ||
    bytes > 64 * 1024 * 1024
  )
    throw new Error('Invalid connection count, repetitions or payload size');
  const server = await startServer('--echo');
  const sockets: Socket[] = [];
  const closed: Promise<unknown>[] = [];
  const request = Buffer.concat([
    Buffer.from(
      'POST / HTTP/1.1\r\nHost: local\r\nContent-Length: ' + bytes + '\r\n\r\n'
    ),
    Buffer.alloc(bytes, 65),
  ]);
  const open = async () => {
    const socket = connect(server.port, '127.0.0.1');
    sockets.push(socket);
    closed.push(once(socket, 'end'));
    let left = bytes;
    let head = '';
    for (let round = 0; round < repeats; round++) {
      socket.write(request);
      left = bytes;
      head = '';
      do {
        const [chunk] = await once(socket, 'data');
        if (!head.endsWith('\r\n\r\n')) {
          head += chunk.toString('latin1');
          const end = head.indexOf('\r\n\r\n');
          if (end < 0) continue;
          left -= head.length - end - 4;
          head = head.slice(0, end + 4);
          if (!head.startsWith('HTTP/1.1 200 ') || !head.includes('timeout=5'))
            throw new Error('Unexpected response');
        } else left -= chunk.length;
      } while (left > 0 || !head.endsWith('\r\n\r\n'));
      if (left) throw new Error('Unexpected length');
    }
  };
  try {
    const before = await sample(server.pid);
    for (let n = 0; n < count; n += 100)
      await Promise.all(Array.from({ length: Math.min(100, count - n) }, open));
    const start = performance.now();
    const waiting = await sample(server.pid);
    const status = await readFile('/proc/' + server.pid + '/status', 'utf8');
    if (sockets.some((s) => s.readableEnded))
      throw new Error('Expired before sampling');
    await delay(2000);
    const sleeping = await sample(server.pid);
    await Promise.all(closed);
    const after = await sample(server.pid);
    console.log(
      JSON.stringify({
        count,
        bytes,
        repeats,
        ms: performance.now() - start,
        rssKiB: Number(/VmRSS:\s+(\d+)/.exec(status)?.[1]),
        peakKiB: after.peakKiB,
        initialKiB: before.peakKiB,
        serveCpu: (waiting.cpu - before.cpu) / ticks,
        waitCpu: (sleeping.cpu - waiting.cpu) / ticks,
        expiryCpu: (after.cpu - sleeping.cpu) / ticks,
      })
    );
  } finally {
    for (const s of sockets) s.destroy();
    await server.stop();
  }
};
const repeats = Number(process.env.REPEATS ?? 1);
for (const count of process.env.CONNECTIONS
  ? [Number(process.env.CONNECTIONS)]
  : [1000, 10000])
  await measure(count, Number(process.env.BYTES ?? 0));
