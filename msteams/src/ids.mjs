// SPDX-License-Identifier: AGPL-3.0
// Teams' own ids are long, and a private chat has several. The agent gets
// short ones that follow from what does not change: the person or the channel.
import { createHash } from 'node:crypto';

export const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const PREFIX = { p2p: 'dm', group: 'group', channel: 'channel' };
export const chatId = (kind, native) => `${PREFIX[kind]}_${digest(native).slice(0, 12)}`;

export const refOf = id => (/^[A-Za-z0-9_.=-]{1,64}$/.test(id) ? id : `x${digest(id).slice(0, 24)}`);
export const messageId = (chat, ref) => `${chat}:${ref}`;
export function parseMessageId(text) {
  const match = /^((?:dm|group|channel)_[0-9a-f]{12}):([A-Za-z0-9_.=-]{1,64})$/.exec(String(text ?? ''));
  return match ? { chat: match[1], ref: match[2] } : null;
}

// People go by their directory id; whoever has none, by the id Teams gives the bot.
export const isGuid = text => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(text ?? '');
export const isPerson = text => isGuid(text) || /^29:\S{10,}$/.test(text ?? '');

// Teams numbers messages by the millisecond it took them in. Going by that keeps
// both sides in order, whatever the clock here says.
export const isNumber = id => /^[12]\d{12}$/.test(id ?? '');
export const timeOf = (id, otherwise) => (isNumber(id) ? Number(id) : otherwise);
