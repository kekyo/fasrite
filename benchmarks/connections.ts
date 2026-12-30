// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { ClientRequest } from 'node:http';
import type { Socket } from 'node:net';

interface Operation {
  id: number;
  client: number;
  phase: 'warmup' | 'measurement';
  attempts: number;
}

/** Trace the SDK's HTTP attempts, including errors hidden by a retry.
 * @returns Per-measurement transport observer, detached by finish().
 */
export const connections = () => {
  const current = new AsyncLocalStorage<Operation>();
  const sockets = new Map<Socket, number>();
  const events: Record<string, unknown>[] = [];
  const origin = performance.now();
  const time = () => performance.now() - origin;
  let operations = 0;
  const created = (message: unknown) => {
    const op = current.getStore();
    const { request } = message as { request: ClientRequest };
    if (!op || !(request instanceof ClientRequest)) return;
    const attempt = ++op.attempts;
    const entry: Record<string, unknown> = {
      id: op.id,
      client: op.client,
      phase: op.phase,
      attempt,
      start: time(),
    };
    events.push(entry);
    request.once('socket', (socket) => {
      if (!sockets.has(socket)) {
        const id = sockets.size + 1;
        sockets.set(socket, id);
        socket.once('connect', () => {
          entry.connected = time();
        });
        socket.once('close', () => {
          events.push({ socket: id, closed: time() });
        });
      }
      entry.socket = sockets.get(socket);
      entry.assigned = time();
      entry.reused = request.reusedSocket;
    });
    request.once('response', (res) => {
      entry.connection =
        Number(res.headers['x-fasrite-connection']) || undefined;
      entry.status = res.statusCode;
      res.once('end', () => {
        entry.end = time();
      });
    });
    request.once('error', (err: NodeJS.ErrnoException) => {
      entry.error = err.code ?? err.message;
      entry.end = time();
    });
  };
  const channel = 'http.client.request.created';
  subscribe(channel, created);
  return {
    run: (
      phase: Operation['phase'],
      client: number,
      work: (id: number) => Promise<void>
    ) =>
      current.run(
        { id: ++operations, client, phase, attempts: 0 },
        work,
        client
      ),
    disconnect: () => {
      // Only after a complete round. Never interrupt an in-flight operation.
      for (const socket of sockets.keys())
        if (!socket.destroyed) socket.destroy();
    },
    time,
    finish: () => {
      unsubscribe(channel, created);
      return { connections: sockets.size, events };
    },
  };
};
