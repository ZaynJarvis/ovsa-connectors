// SPDX-License-Identifier: AGPL-3.0
// What WhatsApp reports, in plain records that can wait on disk. Nothing is
// looked up or decided here, so no event is lost between WhatsApp and the disk.
import { createHash } from 'node:crypto';
import { getPollCreationMessage, normalizeMessageContent, proto, toNumber, WAMessageStubType } from 'baileys';
import { read } from './content.mjs';

const seconds = value => toNumber(value) * 1000;
export const encode = content => Buffer.from(proto.Message.encode(proto.Message.fromObject(content)).finish()).toString('base64');
export const decode = body => proto.Message.decode(Buffer.from(body));

// An edit keeps the message's secret, which later edits and votes are read with.
export function editedBody(edited, before) {
  const message = decode(Buffer.from(edited, 'base64'));
  message.messageContextInfo ??= before ? decode(before).messageContextInfo : undefined;
  return Buffer.from(proto.Message.encode(message).finish());
}

// The key as WhatsApp needs it back, and both names of the chat and sender. A
// reaction, vote or edit counts for the chat it came in, whatever it names.
const keyOf = key => ({
  remoteJid: key.remoteJid, id: key.id, fromMe: Boolean(key.fromMe), ...(key.participant ? { participant: key.participant } : {}),
});
const who = key => ({ chat: key.remoteJid, chatAlt: key.remoteJidAlt ?? null, sender: key.participant ?? null, senderAlt: key.participantAlt ?? null });

function record(message) {
  const { key } = message;
  if (!key?.remoteJid || !key.id) return null;
  const content = read(message.message, key);
  if (!content) return null;
  const { quote } = content;
  return {
    key: keyOf(key), ...who(key), at: seconds(message.messageTimestamp) || Date.now(), push: message.pushName || null,
    content: { ...content, quote: quote && { id: quote.id, participant: quote.participant, ...quoted(quote.content) } },
    body: message.message ? encode(message.message) : null,
  };
}
function quoted(content) {
  const shown = content ? read(content) : null;
  return shown ? { type: shown.type, text: shown.text, file: shown.file, body: encode(content) } : { text: '', body: null };
}

const person = contact => ({
  id: contact.id, lid: contact.lid ?? null, phone: contact.phoneNumber ?? null,
  saved: contact.name ?? null, push: contact.notify ?? contact.verifiedName ?? null,
});
const member = participant => ({ id: participant.id, lid: participant.lid ?? null, phone: participant.phoneNumber ?? null });
const until = time => (time === null || time === 0 ? 0 : toNumber(time) < 0 ? 8.64e15 : toNumber(time) < 1e12 ? seconds(time) : toNumber(time));
const chat = item => ({
  id: item.id, name: item.name ?? null, at: item.conversationTimestamp ? seconds(item.conversationTimestamp) : null,
  muted: item.muteEndTime === undefined ? null : until(item.muteEndTime),
  expires: item.ephemeralExpiration === undefined ? null : toNumber(item.ephemeralExpiration ?? 0),
});

function change({ key, update }) {
  if (!key?.id || !update) return null;
  const at = { ...who(update.key ?? key), id: key.id };
  if (update.messageStubType === WAMessageStubType.REVOKE) return { kind: 'recall', ...at, mine: Boolean(update.key?.fromMe), time: Date.now() };
  const edited = update.message?.editedMessage?.message;
  if (edited) {
    const content = read(edited);
    const time = toNumber(update.editTimestampMs) || seconds(update.messageTimestamp) || Date.now();
    return content && { kind: 'edit', ...at, mine: Boolean(key.fromMe), time, content: { type: content.type, text: content.text, file: content.file, mentions: content.mentions }, body: encode(edited) };
  }
  return null;
}
function votes({ key, update }) {
  return (update?.pollUpdates ?? []).filter(item => item.vote).map(item => ({
    ...who(item.pollUpdateMessageKey), id: key.id, mine: Boolean(item.pollUpdateMessageKey.fromMe), time: toNumber(item.senderTimestampMs) || Date.now(),
    chosen: (item.vote.selectedOptions ?? []).map(hash => Buffer.from(hash).toString('hex')),
  }));
}

// Calls stage(kind, record) for every event of this socket that matters here.
export function receive(socket, stage, logger) {
  // One that cannot be read must not take the others with it.
  const all = (items, read) => items.flatMap(item => {
    try { return read(item) || []; } catch (error) { logger.warn('not_read', { error }); return []; }
  });
  const each = (kind, items, read) => { for (const item of all(items, read)) stage(kind, item); };
  socket.ev.on('messaging-history.set', ({ chats = [], contacts = [], messages = [], lidPnMappings = [] }) => stage('history', {
    pairs: lidPnMappings.map(({ lid, pn }) => ({ id: lid, lid, phone: pn })), people: contacts.map(person),
    chats: chats.map(chat), messages: all(messages, record),
  }));
  socket.ev.on('messages.upsert', ({ messages }) => each('message', messages, record));
  socket.ev.on('messages.update', updates => {
    each('change', updates, change);
    each('vote', updates, votes);
  });
  socket.ev.on('messages.reaction', items => each('reaction', items, ({ key, reaction }) => reaction?.key && {
    ...who(reaction.key), id: key.id, mine: Boolean(reaction.key.fromMe), emoji: reaction.text ?? '', time: toNumber(reaction.senderTimestampMs) || Date.now(),
  }));
  socket.ev.on('contacts.upsert', contacts => each('person', contacts, person));
  socket.ev.on('contacts.update', contacts => each('person', contacts, person));
  socket.ev.on('chats.upsert', chats => each('chat', chats, chat));
  socket.ev.on('chats.update', chats => each('chat', chats, chat));
  socket.ev.on('groups.upsert', groups => each('joined', groups, ({ id, subject, author, authorPn }) => ({
    id, name: subject, author: author ?? null, authorAlt: authorPn ?? null, time: Date.now(),
  })));
  // Without an author it is a list of groups that was asked for.
  socket.ev.on('groups.update', groups => each('renamed', groups, ({ id, subject, author, authorPn }) => subject && author && {
    id, name: subject, author, authorAlt: authorPn ?? null, time: Date.now(),
  }));
  socket.ev.on('group-participants.update', ({ id, author, authorPn, participants, action }) => {
    if (action === 'add' || action === 'remove') {
      stage('members', { id, action, author: author ?? null, authorAlt: authorPn ?? null, members: participants.map(member), time: Date.now() });
    }
  });
  socket.ev.on('call', calls => each('call', calls, ({ id, from, chatId, isGroup, isVideo, status, date }) => status === 'offer'
    && { id, from, chat: chatId, group: Boolean(isGroup), video: Boolean(isVideo), time: date ? new Date(date).getTime() : Date.now() }));
}

// A vote names its options by hash.
export function chosenOptions(poll, hashes) {
  const message = normalizeMessageContent(decode(poll));
  const made = getPollCreationMessage(message);
  return (made?.options ?? []).map(option => option.optionName ?? '')
    .filter(name => hashes.includes(createHash('sha256').update(name).digest('hex')));
}
