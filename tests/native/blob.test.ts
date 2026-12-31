// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { startServer } from '../server.ts';

test('refuses missing and incorrect Shared Key credentials before accepting uploads', async () => {
  const server = await startServer();
  try {
    const url =
      'http://127.0.0.1:' +
      server.port +
      '/devstoreaccount1/container?restype=container';
    for (const authorization of ['', 'SharedKey devstoreaccount1:AAAA']) {
      const response = await fetch(url, {
        method: 'PUT',
        headers: { authorization, 'x-ms-date': new Date().toUTCString() },
      });
      expect(response.status).toBe(403);
    }
  } finally {
    await server.stop();
  }
});
