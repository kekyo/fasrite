// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { request, Agent } from 'node:http';
import { once } from 'node:events';
import { startServer } from '../tests/server.ts';
import { measure } from './measure.ts';

import { sample, ticks } from './suite.ts';
const metrics = process.env.METRICS === '1';
const server = await startServer('--echo', ...(metrics ? ['--metrics'] : []));
const counters = async () =>
  (
    await fetch('http://127.0.0.1:' + server.port + '/__fasrite/metrics')
  ).json();
const agent = new Agent({ keepAlive: true });
try {
  for (const bytes of [0, 1024, 65536]) {
    const body = Buffer.alloc(bytes, 65);
    let before = await sample(server.pid);
    await measure(
      'HTTP echo',
      bytes,
      async () => {
        const req = request({
          host: '127.0.0.1',
          port: server.port,
          agent,
          method: 'POST',
          headers: { 'content-length': bytes },
        });
        req.end(body);
        const [response] = await once(req, 'response');
        let size = 0;
        for await (const data of response) size += data.length;
        if (response.statusCode !== 200 || size !== bytes)
          throw new Error('Unexpected response');
      },
      async () => {
        if (metrics) await counters();
        before = await sample(server.pid);
      }
    );
    const after = await sample(server.pid);
    console.log(
      JSON.stringify({
        bytes,
        serverCpuSeconds: (after.cpu - before.cpu) / ticks,
        serverPeakKiB: after.peakKiB,
        counters: metrics ? await counters() : undefined,
      })
    );
  }
} finally {
  agent.destroy();
  await server.stop();
}
