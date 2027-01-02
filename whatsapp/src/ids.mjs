// SPDX-License-Identifier: AGPL-3.0
// WhatsApp knows a person by a private id (…@lid) and, where it shows one, by
// phone number (…@s.whatsapp.net). Groups end in @g.us.
import { createHash } from 'node:crypto';
import { isJidGroup, isLidUser, isPnUser, jidNormalizedUser } from 'baileys';

export const isGroup = jid => Boolean(isJidGroup(jid));
export const isLid = jid => Boolean(isLidUser(jid));
export const isPhone = jid => Boolean(isPnUser(jid));
export const isPerson = jid => isLid(jid) || isPhone(jid);
export const plain = jid => (typeof jid === 'string' && jid ? jidNormalizedUser(jid) : '');
export const userOf = jid => jid.split('@')[0];

export const phoneOf = jid => (isPhone(jid) ? `+${userOf(jid)}` : null);
export const phoneJid = phone => `${phone.replace(/\D/g, '')}@s.whatsapp.net`;
// +49 (151) 234-567 and 0049151234567 as one number, or null when it is none.
export function phoneNumber(text) {
  const digits = /^\s*(?:\+|00)([\d\s().\-/]{6,30})$/.exec(String(text))?.[1].replace(/\D/g, '') ?? '';
  return /^[1-9]\d{5,14}$/.test(digits) ? `+${digits}` : null;
}

export const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// The sender picks a message's id, so one that would not fit a tool argument
// is replaced. The key kept with the message has the real one.
export const refOf = id => (/^[A-Za-z0-9_.=-]{1,80}$/.test(id) ? id : `x${digest(id).slice(0, 32)}`);
export const messageId = (chat, ref) => `wa:${chat}:${ref}`;
export function parseMessageId(text) {
  const match = /^wa:([^:\s]+@[a-z.]+):([A-Za-z0-9_.=-]{1,80})$/.exec(String(text ?? ''));
  return match ? { chat: match[1], ref: match[2] } : null;
}
