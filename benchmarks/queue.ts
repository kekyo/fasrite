// fasrite - Faster native Azurite implementation
// Copyright (c) Kouji Matsui. (@kekyo@mi.kekyo.net)
// Under MIT.
// https://github.com/kekyo/fasrite/
//

import { queues } from '../tests/compatibility/adapter/account.ts';
import { compare, populate } from './suite.ts';

const queueAt = (port: number) => queues(port).getQueueClient('benchmark');
const bytes = Number(process.env.MESSAGE_BYTES ?? 1024);
const message = 'a'.repeat(bytes);
const hidden = Number(process.env.HIDDEN ?? 0);
if (hidden < 0 || hidden > 1 || !Number.isFinite(hidden))
  throw new Error('Invalid hidden ratio');

await compare('queue', async (port, bench) => {
  const queue = queueAt(port);
  await queue.create();
  await populate(Number(process.env.DEPTH ?? 0), async (i) =>
    queue.sendMessage(message, {
      visibilityTimeout: i < Number(process.env.DEPTH) * hidden ? 3600 : 0,
    })
  );
  await bench('Send', bytes, async () => {
    await queue.sendMessage(message);
  });
  await bench('Peek', bytes, async () => {
    const items = (await queue.peekMessages()).peekedMessageItems;
    if (items[0]?.messageText !== message)
      throw new Error('Unexpected peeked message');
  });
  const receipts: { messageId: string; popReceipt: string }[] = [];
  const receive = async () => {
    const { receivedMessageItems } = await queue.receiveMessages({
      visibilityTimeout: 3600,
    });
    const entry = receivedMessageItems[0];
    if (entry?.messageText !== message)
      throw new Error('Unexpected dequeued message');
    receipts.push(entry);
  };
  await bench('Receive', bytes, receive);
  let cursor = 0;
  await bench('Update', bytes, async () => {
    const entry = receipts[cursor++];
    const changed = await queue.updateMessage(
      entry.messageId,
      entry.popReceipt,
      message,
      0
    );
    if (!changed.popReceipt || changed.popReceipt === entry.popReceipt)
      throw new Error('Missing receipt update');
  });
  receipts.length = 0;
  await bench('Receive after update', bytes, receive);
  cursor = 0;
  await bench('Delete message', 0, async () => {
    const entry = receipts[cursor++];
    await queue.deleteMessage(entry.messageId, entry.popReceipt);
  });
  return async (restored) => {
    await queueAt(restored).getProperties();
  };
});
