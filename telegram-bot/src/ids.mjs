// SPDX-License-Identifier: AGPL-3.0
// Chats and people keep Telegram's numbers, and a private chat has the number of
// the person in it. A message is its chat and its number there: -1001234:56. A
// topic goes by the message that opened it.
import { createHash } from 'node:crypto';

export const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export const messageId = (chat, ref) => `${chat}:${ref}`;
// Besides messages there are clicks on buttons (c…) and notices (n…).
export function parseMessageId(text) {
  const match = /^(-?\d{1,20}):(\d{1,15}|[cn][0-9a-f]{12})$/.exec(String(text ?? ''));
  return match ? { chat: match[1], ref: match[2] } : null;
}
export const isPerson = id => /^[1-9]\d{0,15}$/.test(id ?? '');
