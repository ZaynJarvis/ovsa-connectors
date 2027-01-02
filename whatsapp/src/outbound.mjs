// SPDX-License-Identifier: AGPL-3.0
// What the agent does in WhatsApp: messages, files, reactions, polls, groups.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { getBinaryNodeChild } from 'baileys';
import { quiet } from './account.mjs';
import { fileName, page, period, Refusal } from './bridge.mjs';
import { fileSize } from './content.mjs';
import { within } from './directory.mjs';
import { directive, placeMentions, toWhatsApp } from './format.mjs';
import { digest, isGroup, isPerson, messageId, parseMessageId, phoneNumber, userOf } from './ids.mjs';
import { decode, encode } from './receive.mjs';

const EMOJI = {
  OK: '👌', THUMBSUP: '👍', DONE: '✅', THANKS: '🙏', OnIt: '👀', LGTM: '👍', SMILE: '😊', HEART: '❤️', CLAP: '👏', MUSCLE: '💪',
  FIRE: '🔥', PARTY: '🎉', JIAYI: '➕', SOB: '😭', THINKING: '🤔', LAUGH: '😂', WOW: '😮', SAD: '😢', CRY: '😢', NO: '❌', EYES: '👀',
};
const TYPES = {
  pdf: 'application/pdf', csv: 'text/csv', txt: 'text/plain', md: 'text/markdown', html: 'text/html', json: 'application/json', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ics: 'text/calendar', vcf: 'text/vcard',
  mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg; codecs=opus', opus: 'audio/ogg; codecs=opus',
};
const REFUSED = {
  401: 'the person blocked this account or is not reachable', 403: 'this account may not write here', 404: 'there is no such chat', 420: 'too many messages, try later',
  463: 'WhatsApp holds back messages from this account to people it has not talked to', 479: 'the message could not be encrypted for this person',
};
const DOWNLOAD = 100e6;

export class Outbound {
  #turns = new Map();
  #typing = new Map();

  // online() resolves while there is a connection, report() tells the agent how a group
  // came out. beat: how often "typing…" is shown again.
  constructor({ store, directory, self, owner, socket, logger, online, media, report, pace = 1000, patience = 20_000, beat = 8000 }) {
    Object.assign(this, { store, directory, self, owner, socket, logger, online, media, report, pace, patience, beat });
    this.operations = {
      'message.send': input => this.send(input), 'message.reply': input => this.reply(input),
      'message.react': input => this.react(input), 'message.reaction.delete': input => this.unreact(input),
      'message.retract': input => this.retract(input), 'message.media': input => this.fetch(input),
      'message.search': input => this.search(input), 'chat.list': input => this.chats(input),
      'chat.messages': input => this.messages(input), 'chat.members.list': input => this.members(input),
    };
  }

  // One message at a time per chat, at a pace a person could keep.
  #inTurn(key, work, pace = this.pace) {
    const turn = (this.#turns.get(key) ?? Promise.resolve()).then(work);
    const rest = turn.catch(() => {}).then(() => pace && sleep(pace, undefined, { ref: false }));
    this.#turns.set(key, rest);
    void rest.then(() => { if (this.#turns.get(key) === rest) this.#turns.delete(key); });
    return turn;
  }

  // WhatsApp answers every message it takes, or says why it does not.
  #accepted(id) {
    let settle;
    const answer = new Promise(resolve => { settle = resolve; });
    const listen = node => { if (node.attrs?.id === id) settle(node.attrs.error ? Number(node.attrs.error) : 0); };
    this.socket.ws.on('CB:ack,class:message', listen);
    return {
      wait: () => within(this.patience, answer).then(code => {
        if (code === null) throw new Refusal('WhatsApp has not confirmed the message');
        if (code) throw Object.assign(new Refusal(`WhatsApp refused the message: ${REFUSED[code] ?? `error ${code}`}`), { refused: true });
      }),
      done: () => this.socket.ws.off('CB:ack,class:message', listen),
    };
  }

  // Sends one message. Its id follows from the key, so sending it again after
  // an unclear end is the same message to everyone who got it.
  async #post(chat, content, { key, row, quoted = null }) {
    const id = `3EB0${digest(chat, key).slice(0, 18).toUpperCase()}`;
    return this.#inTurn(chat, async () => {
      await this.online();
      this.#stopTyping(chat);
      const mine = { remoteJid: chat, id, fromMe: true };
      this.store.save({ chat, ref: id, key: mine, sender: this.self.id, mine: true, at: Date.now(), file: null, state: 'sent', ...row });
      const accepted = this.#accepted(id);
      let sent = null;
      try {
        const expires = this.store.chat(chat)?.expires;
        sent = await this.socket.sendMessage(chat, content, {
          messageId: id, ...(quoted ? { quoted } : {}), ...(expires ? { ephemeralExpiration: expires } : {}),
        });
        if (sent?.message) this.store.change(chat, id, { body: Buffer.from(encode(sent.message), 'base64') });
        await accepted.wait();
      } catch (error) {
        if (error.refused || !sent) this.store.drop(chat, id);
        throw error;
      } finally { accepted.done(); }
      return { message_id: messageId(chat, id), chat_id: chat };
    });
  }

  async #chat(text) {
    const phone = phoneNumber(text);
    const chat = phone ? await this.directory.lookUp(phone) : this.directory.known(String(text ?? '').trim());
    if (isGroup(chat)) {
      if (!this.store.chat(chat) || this.store.chat(chat).left) throw new Refusal('This account is not in that group');
    } else if (!isPerson(chat) || !(phone || chat === this.self.id || chat === this.owner.id || this.store.chat(chat) || this.store.person(chat))) {
      throw new Refusal(`No WhatsApp chat ${text}. Use a chat id, or a phone number with its country code`);
    }
    return chat;
  }

  async send({ chat_id, content, idempotency_key: key }) {
    const earlier = this.store.done(`sent:${key}`);
    if (earlier) return earlier;
    const order = content.type === 'markdown' ? directive(content.text) : null;
    let result;
    if (order?.kind === 'group') {
      if (chat_id !== 'new-group') throw new Refusal('To create a group, send the [group: …] message to chat_id "new-group"');
      result = await this.#createGroup(order, content, key);
    } else if (chat_id === 'new-group') {
      throw new Refusal('Start the message with [group: name | people], then its first message on the next line');
    } else {
      result = await this.#say(await this.#chat(chat_id), content, { key, order });
    }
    return this.store.finish(`sent:${key}`, result);
  }

  async reply({ message_id, content, idempotency_key: key }) {
    const earlier = this.store.done(`sent:${key}`);
    if (earlier) return earlier;
    const { chat, row } = this.#find(message_id);
    // In a private chat the answer to the last line needs no quote.
    const quote = row.key && row.body && (isGroup(chat) || this.store.newest(chat)?.ref !== row.ref);
    const order = content.type === 'markdown' ? directive(content.text) : null;
    if (order?.kind === 'group') throw new Refusal('To create a group, send the [group: …] message to chat_id "new-group"');
    const quoted = quote ? { key: row.key, message: decode(row.body) } : null;
    return this.store.finish(`sent:${key}`, await this.#say(chat, content, { key, order, quoted, quote: quote ? row.ref : null }));
  }

  #find(id) {
    const parsed = parseMessageId(id);
    const chat = parsed && this.directory.known(parsed.chat);
    const row = chat && this.store.message(chat, parsed.ref);
    if (!row) throw new Refusal('No such WhatsApp message here');
    return { chat, row };
  }

  async #say(chat, content, { key, order = null, quoted = null, quote = null }) {
    const post = (message, row) => this.#post(chat, message, { key, row: { quote, ...row }, quoted });
    if (content.type === 'file') return this.#file(content, post);
    if (order?.kind === 'poll') {
      const options = [...new Set(order.options)];
      if (!order.question || options.length < 2 || options.length > 12) throw new Refusal('A poll has a question and 2 to 12 different options: [poll: question | option | option]');
      if (order.rest) throw new Refusal('A poll is a message of its own. Send the other text separately');
      return post({ poll: { name: order.question, values: options, selectableCount: 1 } }, { type: 'poll', text: `[poll: ${[order.question, ...options].join(' | ')}]` });
    }
    if (order?.kind === 'add') {
      if (!isGroup(chat)) throw new Refusal('People can be added to a group only');
      const outcome = await this.#add(chat, await this.#people(order.people), key);
      if (!outcome.in.length && !outcome.invited.length && !outcome.pending.length) throw new Refusal(outcome.text || 'Name the people to add');
      const told = this.#tell(chat, outcome.text, outcome.incomplete, key);
      if (!order.rest) return { message_id: told, chat_id: chat };
      content = { ...content, text: order.rest };
    }
    const people = [];
    for (const { id, name } of content.mentions ?? []) {
      const person = await this.directory.find(id ?? name, chat);
      const jid = await this.directory.mentionIn(chat, person);
      people.push({ jid, name: name ?? this.directory.name(person), user: userOf(jid) });
    }
    const text = placeMentions(toWhatsApp(content.text), people);
    if (!text) throw new Refusal('The message is empty');
    return post({ text, linkPreview: null, ...(people.length ? { mentions: people.map(({ jid }) => jid) } : {}) },
      { type: 'text', text: people.reduce((said, { user, name }) => said.replaceAll(`@${user}`, `@${name}`), text) });
  }

  async #file({ path: file, name }, post) {
    const extension = path.extname(name).slice(1).toLowerCase();
    const mimetype = TYPES[extension] ?? 'application/octet-stream';
    const row = type => ({ type, text: type === 'file' ? `[file: ${name}, ${fileSize(fs.statSync(file).size)}]` : type === 'audio' ? '[voice message]' : '', file: { type, name, mime: mimetype, size: fs.statSync(file).size } });
    const url = { url: file };
    if (['jpg', 'jpeg', 'png'].includes(extension)) return post({ image: url, mimetype }, row('image'));
    if (extension === 'mp4') return post({ video: url, mimetype }, row('video'));
    if (extension === 'webp') return post({ sticker: url }, row('sticker'));
    if (['ogg', 'opus'].includes(extension)) return post({ audio: url, mimetype, ptt: true }, row('audio'));
    if (['mp3', 'm4a', 'aac', 'wav'].includes(extension)) {
      // A voice message needs ffmpeg to make. Without it the sound goes as a sound file.
      try { return await post({ audio: url, ptt: true, convertAudio: true }, row('audio')); } catch (error) {
        if (error instanceof Refusal) throw error;
        this.logger.warn('voice_message_not_converted', { error });
        if (extension !== 'wav') return post({ audio: url, mimetype }, row('audio'));
      }
    }
    return post({ document: url, mimetype, fileName: name }, row('file'));
  }

  async #people(names) {
    const people = [];
    for (const name of names) people.push(await this.directory.find(name));
    return [...new Set(people)].filter(id => id !== this.self.id);
  }

  async #createGroup({ name, people, rest }, content, key) {
    if (!name || name.length > 100) throw new Refusal('A group needs a name of at most 100 characters: [group: name | people]');
    if (!rest) throw new Refusal('Write the first message to the group below the [group: …] line');
    await this.online();
    const members = await this.#people(people);
    if (!members.length) throw new Refusal('Name at least one other person: [group: name | person, person]');
    const group = await this.#make(name, members, key);
    return this.#say(group, { ...content, text: rest }, { key });
  }
  async #make(name, members, key) {
    const before = this.store.done(`group:${key}`);
    let group = before?.id ?? null;
    if (!group) {
      // It may exist already, when the last attempt ended before it could be noted.
      if (before) {
        const groups = Object.values(await this.socket.groupFetchAllParticipating());
        group = groups.find(one => one.subject === name && this.directory.known(one.owner, one.ownerPn) === this.self.id && one.creation * 1000 > before.at - 60_000)?.id ?? null;
      } else this.store.finish(`group:${key}`, { at: Date.now() });
      if (!group) group = (await this.socket.groupCreate(name, members.map(id => this.directory.address(id)))).id;
      this.store.finish(`group:${key}`, { id: group, at: Date.now() });
    }
    const metadata = this.directory.setGroup(await this.socket.groupMetadata(group));
    const present = new Set(await this.directory.members(metadata.id));
    const outcome = await this.#add(group, members.filter(id => !present.has(id)), key, members.filter(id => present.has(id)));
    this.#tell(group, `You created the group "${name}". ${outcome.text}`, outcome.incomplete, key);
    return group;
  }
  // A line in the group says how it came out, and calls the agent when someone is missing.
  #tell(chat, text, addressed, key) {
    const ref = `n${digest(chat, key).slice(0, 24)}`;
    this.report({ chat, ref, text: `[${text}]`, addressed, time: Date.now() });
    return messageId(chat, ref);
  }

  // Adds people; whoever does not let this account add them gets an invitation.
  async #add(group, people, key, present = []) {
    await this.online();
    const outcome = { in: [...present], invited: [], pending: [], failed: [] };
    if (people.length) {
      const results = await this.socket.groupParticipantsUpdate(group, people.map(id => this.directory.address(id)), 'add');
      for (const result of results) {
        const person = this.directory.known(result.jid, result.phoneNumber);
        const invite = getBinaryNodeChild(result.content, 'add_request')?.attrs;
        if (['200', '409'].includes(String(result.status))) outcome.in.push(person);
        else if (result.addOutcome === 'pending') outcome.pending.push(person);
        else if (invite?.code && await this.#invite(group, person, invite, key)) outcome.invited.push(person);
        else outcome.failed.push([person, result.status]);
      }
      this.directory.forgetGroup(group);
    }
    const names = people => people.map(id => this.directory.label(id)).join(', ');
    outcome.incomplete = Boolean(outcome.invited.length || outcome.pending.length || outcome.failed.length);
    outcome.text = [
      outcome.in.length ? `In the group: ${names(outcome.in)}.` : '',
      outcome.invited.length ? `Cannot be added by this account, so sent an invitation to join: ${names(outcome.invited)}.` : '',
      outcome.pending.length ? `Waiting for a group admin to approve: ${names(outcome.pending)}.` : '',
      outcome.failed.length ? `Not added: ${outcome.failed.map(([id, status]) => `${this.directory.label(id)} (${{ 401: 'blocked this account', 403: 'does not allow it', 408: 'left the group recently' }[status] ?? `WhatsApp error ${status}`})`).join(', ')}.` : '',
    ].filter(Boolean).join(' ');
    return outcome;
  }
  async #invite(group, person, { code, expiration }, key) {
    const subject = this.store.chat(group)?.name ?? '';
    try {
      await this.#post(person, { groupInvite: { jid: group, subject, inviteCode: code, inviteExpiration: Number(expiration) } },
        { key: `${key}:invite`, row: { type: 'text', text: `[invitation to the group ${subject}]` } });
      this.store.finish(`invited:${group}:${person}`, true);
      return true;
    } catch (error) { this.logger.warn('invitation_not_sent', { error }); return false; }
  }

  async react({ message_id, emoji_type }) {
    const { chat, row } = this.#find(message_id);
    const code = /^U([0-9A-F]{4,6}(?:_[0-9A-F]{4,6})*)$/i.exec(emoji_type)?.[1];
    const name = code ? emoji_type : Object.keys(EMOJI).find(one => one.toLowerCase() === emoji_type.toLowerCase());
    const emoji = code ? String.fromCodePoint(...code.split('_').map(part => parseInt(part, 16))) : EMOJI[name];
    if (!emoji) throw new Refusal(`No emoji "${emoji_type}". Use ${Object.keys(EMOJI).join(', ')}, or a code point such as U1F680`);
    if (!row.key) throw new Refusal('This line is a notice, not a message');
    await this.#mark(chat, row, name, emoji);
    if (name === 'OnIt') this.#type(chat, message_id);
    return { message_id, reaction_id: name };
  }
  async unreact({ message_id, reaction_id }) {
    const { chat, row } = this.#find(message_id);
    if (reaction_id === 'OnIt') this.#stopTyping(chat, message_id);
    await this.#mark(chat, row, reaction_id);
    return { message_id, reaction_id };
  }
  // Puts a reaction on a message, or takes it off. There is one per person. One after
  // the other, as the agent may do two things at once. It is noted first, as an
  // account hears of its own reactions, too.
  #mark(chat, row, name, emoji = '') {
    const key = `reaction:${messageId(chat, row.ref)}`;
    return this.#inTurn(key, async () => {
      const there = this.store.reaction(chat, row.ref, this.self.id) ?? '';
      const [last, was] = this.store.done(key) ?? [];
      // Another one has taken the place of what is to go.
      if (!emoji && (last !== name || was !== there)) return;
      await this.online();
      this.store.saveReaction(chat, row.ref, this.self.id, emoji);
      try { await this.socket.sendMessage(chat, { react: { text: emoji, key: row.key } }); } catch (error) {
        this.store.saveReaction(chat, row.ref, this.self.id, there);
        throw error;
      }
      this.store.finish(key, emoji ? [name, emoji] : []);
    }, 0);
  }

  // "typing…" lasts seconds, and shows only for an account that is online. When more is
  // said, Core marks the new message before it takes the mark off the former one.
  #type(chat, on) {
    clearInterval(this.#typing.get(chat)?.timer);
    const show = () => { void within(5000, Promise.all([this.socket.sendPresenceUpdate('available'), this.socket.sendPresenceUpdate('composing', chat)])); };
    show();
    const end = Date.now() + 600_000;
    this.#typing.set(chat, { on, timer: setInterval(() => (Date.now() < end ? show() : this.#stopTyping(chat)), this.beat).unref() });
  }
  #stopTyping(chat, on = null) {
    const typing = this.#typing.get(chat);
    if (!typing || (on && typing.on !== on)) return;
    clearInterval(typing.timer);
    this.#typing.delete(chat);
    void within(5000, this.socket.sendPresenceUpdate('paused', chat));
    if (!this.#typing.size) void within(5000, this.socket.sendPresenceUpdate('unavailable'));
  }
  stop() { for (const chat of [...this.#typing.keys()]) this.#stopTyping(chat); }

  async retract({ message_id }) {
    const { chat, row } = this.#find(message_id);
    if (row.state !== 'sent') throw new Refusal('Only messages you sent can be taken back');
    if (row.type !== 'recalled') {
      await this.online();
      await this.socket.sendMessage(chat, { delete: row.key });
      this.store.change(chat, row.ref, { type: 'recalled', text: '', file: null, body: null });
    }
    return { message_id, retracted: true };
  }

  async fetch({ message_id }) {
    const { row } = this.#find(message_id);
    if (!row.file || !row.body) throw new Refusal('This message has no file');
    if (row.file.size > DOWNLOAD) throw new Refusal(`The file is ${fileSize(row.file.size)}; at most ${fileSize(DOWNLOAD)} can be fetched`);
    const file = path.join(this.media, `${digest(row.chat, row.ref).slice(0, 24)}-${fileName(row.file.name)}`);
    if (!fs.existsSync(file)) {
      await this.online();
      try {
        const stream = await this.socket.downloadMediaMessage({ key: row.key, message: decode(row.body) }, 'stream', {},
          { logger: quiet(this.logger), reuploadRequest: message => this.socket.updateMediaMessage(message) });
        await pipeline(stream, fs.createWriteStream(`${file}.part`, { mode: 0o600 }));
      } catch (error) {
        fs.rmSync(`${file}.part`, { force: true });
        this.logger.warn('file_not_fetched', { error });
        throw new Refusal('WhatsApp no longer has this file, or it could not be read');
      }
      fs.renameSync(`${file}.part`, file);
    }
    const kind = row.file.type === 'sticker' ? 'image' : row.file.type;
    return { media: [{ path: file, name: row.file.name, kind, mime_type: row.file.mime, size: fs.statSync(file).size }] };
  }

  #row = row => ({
    message_id: messageId(row.chat, row.ref), chat_id: row.chat, create_time: new Date(row.at).toISOString(), msg_type: row.type,
    sender: { id: row.sender, name: this.directory.name(row.sender), type: row.state === 'sent' ? 'bot' : 'user' },
    content: [row.type === 'recalled' ? '[recalled]' : row.text, row.file ? `[attachment type=${row.file.type} id=file]` : '', row.quote ? `[in reply to message_id=${messageId(row.chat, row.quote)}]` : '']
      .filter(Boolean).join(' ').replace(/\s*\n\s*/g, ' ⏎ '),
    conversation: { id: row.chat, tenant_id: this.self.id, thread_id: null },
  });
  async messages({ chat_id, limit = 20 }) {
    return page(this.store.history(await this.#chat(chat_id), limit + 1).map(this.#row), limit);
  }
  async search({ query, chat_id = null, limit = 20, ...range }) {
    return page(this.store.search(query, { chat: chat_id && await this.#chat(chat_id), ...period(range), limit: limit + 1 }).map(this.#row), limit);
  }
  async chats({ query = '', limit = 100 }) {
    const wanted = query.toLocaleLowerCase().trim();
    const chats = this.store.chats().map(chat => ({
      chat_id: chat.id, name: isGroup(chat.id) ? chat.name ?? '' : this.directory.label(chat.id), chat_status: chat.muted > Date.now() ? 'muted' : 'normal',
      chat_type: isGroup(chat.id) ? 'group' : 'p2p', external: chat.id !== this.owner.id,
    })).filter(chat => chat.name.toLocaleLowerCase().includes(wanted));
    return { chats: chats.slice(0, limit), has_more: chats.length > limit };
  }
  async members({ chat_id, limit = 200 }) {
    const chat = await this.#chat(chat_id);
    const people = await this.directory.members(chat);
    return {
      chat_id: chat, has_more: people.length > limit, next_cursor: null,
      members: people.slice(0, limit).map(id => ({ user_id: id, name: this.directory.label(id), is_bot: id === this.self.id, is_self: id === this.self.id, deleted: false })),
    };
  }
}
