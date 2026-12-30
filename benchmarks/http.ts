import { request, Agent } from 'node:http';
import { once } from 'node:events';
import { startServer } from '../tests/server.ts';
import { measure } from './measure.ts';

const server = await startServer('--echo');
const agent = new Agent({ keepAlive: true });
try {
  for (const bytes of [0, 1024, 65536]) {
    const body = Buffer.alloc(bytes, 65);
    await measure('HTTP echo', bytes, async () => {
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
    });
  }
} finally {
  agent.destroy();
  await server.stop();
}
