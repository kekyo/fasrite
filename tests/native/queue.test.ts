// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { test, expect } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../server.ts';
import { queues } from '../compatibility/adapter/account.ts';

for (const mode of ['memory', 'file'])
  test('Queue order, expiry and pop receipts in ' + mode, async () => {
    const dir = await mkdtemp('build/queue-');
    const start = async () => {
      const server = await startServer(
        '--service',
        'queue',
        ...(mode === 'file'
          ? [
              '--location',
              dir,
              // Unix signals terminate Wine without a Windows console interrupt.
              ...(process.env.FASRITE_WINE === '1'
                ? ['--durability', 'group']
                : []),
            ]
          : [])
      );
      return {
        ...server,
        queue: queues(server.port).getQueueClient('receipt'),
      };
    };
    let app = await start();
    try {
      const queue = app.queue;
      await queue.create();
      const sent = await queue.sendMessage('A & <1>');
      await queue.sendMessage('B');
      const item = (await queue.receiveMessages({ visibilityTimeout: 60 }))
        .receivedMessageItems[0];
      expect(item.messageText).toBe('A & <1>');
      expect(item.messageId).toBe(sent.messageId);
      expect(
        (
          await queue.peekMessages({ numberOfMessages: 2 })
        ).peekedMessageItems.map((x) => x.messageText)
      ).toEqual(['B']);
      // The expiring message may disappear during a slow process restart.
      await queue.sendMessage('expires', { messageTimeToLive: 1 });
      if (mode === 'file') {
        await app.stop();
        app = await start();
      }
      const next = (await app.queue.receiveMessages()).receivedMessageItems[0];
      expect(next.messageText).toBe('B');
      await app.queue.deleteMessage(next.messageId, next.popReceipt);
      const updated = await app.queue.updateMessage(
        item.messageId,
        item.popReceipt,
        'C',
        1
      );
      await expect(
        app.queue.deleteMessage(item.messageId, item.popReceipt)
      ).rejects.toMatchObject({ code: 'PopReceiptMismatch' });
      expect(updated.popReceipt).not.toBe(item.popReceipt);
      await delay(1100);
      const reads = await Promise.all([
        app.queue.receiveMessages(),
        app.queue.receiveMessages(),
      ]);
      const items = reads.flatMap((x) => x.receivedMessageItems);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ messageText: 'C', dequeueCount: 2 });
      await app.queue.deleteMessage(items[0].messageId, items[0].popReceipt);
      expect((await app.queue.getProperties()).approximateMessagesCount).toBe(
        0
      );
    } finally {
      await app.stop();
      await rm(dir, { recursive: true });
    }
  });
