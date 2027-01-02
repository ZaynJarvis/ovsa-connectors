// SPDX-License-Identifier: AGPL-3.0
// WhatsApp for the tests: a socket that answers as the real one does. What the
// connector sends still goes through Baileys, which refuses what it cannot send.
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { generateWAMessage, proto, WAMessageStubType } from 'baileys';
import { Client } from '../src/client.mjs';
import { Sessions } from '../src/account.mjs';

export const ME = { id: '100000000000001@lid', lid: '100000000000001@lid', phone: '+4915100000001', name: 'Nova' };
export const OWNER = { id: '200000000000002@lid', phone: '+4915100000002' };
export const ALICE = { id: '300000000000003@lid', phone: '+4915100000003' };
export const BOB = { id: '400000000000004@lid', phone: '+4915100000004' };
export const GROUP = '120363000000000001@g.us';
export const pn = person => `${person.phone.slice(1)}@s.whatsapp.net`;
const quiet = { level: 'silent', child: () => quiet, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
export const settle = async () => { for (let turn = 0; turn < 40; turn += 1) await new Promise(setImmediate); };

export class FakeSocket {
  ev = new EventEmitter();
  ws = new EventEmitter();
  user = { id: `${ME.phone.slice(1)}:7@s.whatsapp.net`, lid: '100000000000001:7@lid', name: ME.name };
  sent = [];
  read = [];
  presence = [];
  groups = new Map();
  refuse = null;
  silent = false;
  private = new Set();
  pairs = new Map([OWNER, ALICE, BOB].map(person => [pn(person), person.id]));
  signalRepository = { lidMapping: { getLIDForPN: async jid => this.pairs.get(jid) ?? null } };

  async connect() { this.ev.emit('connection.update', { connection: 'open' }); }
  async destroy() { this.ev.removeAllListeners(); }
  async onWhatsApp(...jids) { return jids.map(jid => ({ jid, exists: this.pairs.has(jid), lid: this.pairs.get(jid) })).filter(one => one.exists); }
  async readMessages(keys) { this.read.push(...keys); }
  async sendPresenceUpdate(type, jid) { this.presence.push([type, jid]); }
  async sendMessage(jid, content, { messageId, ...options } = {}) {
    const upload = async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' });
    const message = content.delete || content.react ? { key: { remoteJid: jid, fromMe: true, id: messageId ?? 'X' }, message: null }
      : await generateWAMessage(jid, content, { userJid: this.user.id, userLid: this.user.lid, logger: quiet, upload, messageId, ...options });
    this.sent.push({ jid, content, options: { messageId, ...options }, message: message.message });
    if (!this.silent) setImmediate(() => this.ws.emit('CB:ack,class:message', { attrs: { id: messageId, ...(this.refuse ? { error: String(this.refuse) } : {}) } }));
    // What the account does itself comes back, as from any other device.
    if (content.react) this.ev.emit('messages.reaction', [{ key: content.react.key, reaction: { text: content.react.text, senderTimestampMs: Date.now(), key: message.key } }]);
    else if (!content.delete) this.ev.emit('messages.upsert', { type: 'append', messages: [{ ...message, messageTimestamp: now() }] });
    return message;
  }
  async groupFetchAllParticipating() { return Object.fromEntries(this.groups); }
  async groupMetadata(id) { if (!this.groups.has(id)) throw new Error('not a member'); return structuredClone(this.groups.get(id)); }
  addGroup(id, subject, people, extra = {}) {
    this.groups.set(id, { id, subject, owner: ME.id, creation: now(), participants: people.map(person => ({ id: person.id, phoneNumber: pn(person), admin: null })), ...extra });
  }
  async groupCreate(subject, jids) {
    const id = `12036${randomBytes(6).readUIntBE(0, 6)}@g.us`;
    const people = [ALICE, BOB, OWNER].filter(person => jids.includes(pn(person)) && !this.private.has(person.id));
    this.addGroup(id, subject, [ME, ...people]);
    this.created = [...(this.created ?? []), { id, subject, jids }];
    this.ev.emit('groups.upsert', [{ id, subject, author: ME.id, authorPn: pn(ME) }]);
    return this.groupMetadata(id);
  }
  async groupParticipantsUpdate(id, jids, action) {
    return jids.map(jid => {
      const person = [ALICE, BOB, OWNER].find(one => pn(one) === jid || one.id === jid);
      if (this.private.has(person.id)) {
        return { status: '403', jid: person.id, phoneNumber: jid, addOutcome: 'invite_required',
          content: { tag: 'participant', attrs: {}, content: [{ tag: 'add_request', attrs: { code: 'CODE', expiration: '1900000000' } }] } };
      }
      const group = this.groups.get(id);
      group.participants.push({ id: person.id, phoneNumber: pn(person), admin: null });
      this.ev.emit('group-participants.update', { id, author: ME.id, authorPn: pn(ME), participants: [{ id: person.id, phoneNumber: pn(person) }], action });
      return { status: '200', jid: person.id, phoneNumber: jid, content: { tag: 'participant', attrs: {} } };
    });
  }
  async downloadMediaMessage() { return Readable.from([Buffer.from('bytes of the file')]); }
  async updateMediaMessage(message) { return message; }

  // Somebody writes in a private chat or a group.
  say(person, content, { group = null, id = randomBytes(8).toString('hex').toUpperCase(), mine = false, at = now(), type = 'notify', name } = {}) {
    const key = group ? { remoteJid: group, participant: person.id, participantAlt: pn(person), id, fromMe: mine }
      : { remoteJid: person.id, remoteJidAlt: pn(person), id, fromMe: mine };
    const message = { key, messageTimestamp: at, pushName: name, message: proto.Message.fromObject(typeof content === 'string' ? { conversation: content } : content) };
    this.ev.emit('messages.upsert', { type, messages: [message] });
    return key;
  }
  recall(key) {
    this.ev.emit('messages.update', [{ key, update: { message: null, messageStubType: WAMessageStubType.REVOKE, key: { ...key, id: randomBytes(8).toString('hex') } } }]);
  }
  edit(key, text) {
    this.ev.emit('messages.update', [{ key, update: { message: { editedMessage: { message: { conversation: text } } }, messageTimestamp: now(), editTimestampMs: Date.now() } }]);
  }
  react(person, target, emoji, { group = null, mine = false } = {}) {
    this.ev.emit('messages.reaction', [{ key: target, reaction: {
      text: emoji, senderTimestampMs: Date.now(), key: group ? { remoteJid: group, participant: person.id, participantAlt: pn(person), id: 'R' } : { remoteJid: person.id, remoteJidAlt: pn(person), id: 'R', fromMe: mine },
    } }]);
  }
  vote(person, target, options, { mine = false } = {}) {
    this.ev.emit('messages.update', [{ key: target, update: { pollUpdates: [{
      pollUpdateMessageKey: { remoteJid: person.id, remoteJidAlt: pn(person), id: 'V', fromMe: mine },
      vote: { selectedOptions: options.map(option => createHash('sha256').update(option).digest()) }, senderTimestampMs: Date.now(),
    }] } }]);
  }
}
const now = () => Math.floor(Date.now() / 1000);

export const logger = { info() {}, warn(message, fields) { logger.warnings.push([message, fields]); }, error(message, fields) { logger.warnings.push([message, fields]); }, warnings: [] };

// A signed-in connector that is running, and everything it tells Core.
export async function connector({ me = ME, owner = OWNER, socket = new FakeSocket(), state = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-')), start = true, tuning = {} } = {}) {
  const sessions = new Sessions(state);
  if (!sessions.current()) sessions.adopt({ session: sessions.create(), ...me });
  const events = [];
  const failures = [];
  const open = async options => { socket.options = options; return { socket, identity: () => me, close: () => socket.destroy() }; };
  const client = new Client({ state, env: { WHATSAPP_OWNER_PHONE: owner.phone }, logger, open, tuning: { pace: 0, patience: 200, ...tuning } });
  const checked = await client.check();
  if (start) await client.start(async event => { events.push(event); }, async reason => { failures.push(reason); });
  await settle();
  let count = 0;
  return {
    client, socket, state, sessions, checked, events, failures, settle,
    call: (name, input) => client.operations[name]({ idempotency_key: `k${count += 1}`, ...input }),
    last: async () => { await settle(); return events.at(-1); },
    async end() { await client.stop(); fs.rmSync(state, { recursive: true, force: true }); },
  };
}
export const text = (value, more = {}) => ({ type: 'markdown', text: value, ...more });
