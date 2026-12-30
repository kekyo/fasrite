import { test, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import {
  blobSdk,
  connectionString,
  queues,
  tableClient,
} from '../compatibility/adapter/account.ts';

test('serve all three protocols in one process with independent stores', async () => {
  const process = spawn('build/fasrite', ['--service', 'all', '--port', '0'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exit = once(process, 'exit');
  try {
    const ports = [];
    for await (const line of createInterface({ input: process.stdout })) {
      const port = Number(line.split(':').at(-1));
      ports.push(port);
      if (ports.length === 3) break;
    }
    expect(new Set(ports).size).toBe(3);
    const blob = blobSdk.BlobServiceClient.fromConnectionString(
      connectionString(ports[0])
    ).getContainerClient('shared');
    const queue = queues(ports[1]).getQueueClient('shared');
    const table = tableClient(ports[2], 'shared');
    await Promise.all([blob.create(), queue.create(), table.createTable()]);
    await Promise.all([
      blob.getBlockBlobClient('message').upload('X', 1),
      queue.sendMessage('Y'),
      table.createEntity({ partitionKey: 'p', rowKey: 'r', Data: 'Z' }),
    ]);
    expect(
      (await blob.getBlockBlobClient('message').downloadToBuffer()).toString()
    ).toBe('X');
    expect((await queue.peekMessages()).peekedMessageItems[0].messageText).toBe(
      'Y'
    );
    expect((await table.getEntity('p', 'r')).Data).toBe('Z');
  } finally {
    process.kill();
    await exit;
  }
});
