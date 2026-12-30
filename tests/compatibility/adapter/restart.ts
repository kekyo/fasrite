// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { startServer } from '../../server.ts';

const load = createRequire(
  new URL('../../../deps/azurite/package.json', import.meta.url)
);
// The startup tests instantiate the service class directly. Each start creates a new native
// process. Reusing the service directory is the only way to retain its data.
const service = process.env.FASRITE_TEST_SERVICE === 'queue' ? 'queue' : 'blob';
const state = await mkdtemp('restart-');
class RestartServer {
  server?: Awaited<ReturnType<typeof startServer>>;
  async start() {
    this.server = await startServer(
      '--service',
      service,
      ...(process.env.FASRITE_MODE === 'file' ? ['--location', state] : [])
    );
    process.env.FASRITE_ACTIVE_PORT = String(this.server.port);
  }
  getStatus() {
    const { ServerStatus } = load('./dist/src/common/ServerBase.js');
    return this.server?.running() ? ServerStatus.Running : ServerStatus.Closed;
  }
  getHttpServerAddress() {
    if (!this.server) throw new Error('No active listener');
    return 'http://127.0.0.1:' + this.server.port;
  }
  async close() {
    await this.server?.stop();
    this.server = undefined;
  }
  async clean() {
    await this.close();
    await rm(state, { recursive: true, force: true });
  }
}
load(
  service === 'queue'
    ? './dist/src/queue/QueueServer.js'
    : './dist/src/blob/BlobServer.js'
).default = RestartServer;
