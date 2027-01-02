// SPDX-License-Identifier: AGPL-3.0
// From stored records to what the agent is told.
import { nameMentions } from './content.mjs';
import { digest, isGroup, isPerson, messageId, plain, refOf, userOf } from './ids.mjs';
import { chosenOptions, editedBody } from './receive.mjs';

const TOLD = new Set(['shown', 'sent']);
const short = text => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > 300 ? `${flat.slice(0, 300)}…` : flat; };
const said = row => short(row.text || `[${row.file?.type ?? 'message'}]`);
const clock = at => `${new Date(at).toISOString().slice(0, 16)}Z`;
const list = names => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);

export class Inbound {
  constructor({ store, directory, self, owner }) {
    Object.assign(this, { store, directory, self, owner });
    // The owner's own account: only what they write to themselves is for the agent.
    this.personal = self.id === owner.id;
  }

  // The events one record leads to. Each comes with what to note once Core has it.
  async handle(kind, value) { return (await this[kind](value))?.filter(Boolean) ?? []; }

  #admitted(chat) {
    if (this.personal) return chat === this.self.id;
    return (this.store.chat(chat)?.muted ?? 0) <= Date.now();
  }

  #event(chat, { id, kind = 'message.created', at, actor, message, text, attachments = [], data, reply = true, subject }) {
    const group = isGroup(chat);
    return {
      id: `wa_${digest(chat, kind, id).slice(0, 24)}`, kind, occurred_at: at,
      subject: subject ?? { type: 'conversation', id: chat },
      ...(actor ? { actor: { id: actor, type: actor === this.self.id && !this.personal ? 'bot' : 'user', name: this.directory.name(actor) } } : {}),
      conversation: { id: chat, type: group ? 'group' : 'p2p', tenant_id: this.self.id, external: chat !== this.owner.id },
      message: { parent_id: null, root_id: null, thread_root_id: null, mentions: [], ...message },
      content: { text, attachments },
      reply_route: reply ? { action: 'message.reply', input: { message_id: reply === true ? message.id : reply } } : null,
      ...(data ? { data } : {}),
    };
  }

  // A line about the chat rather than in it: who joined, a new name, how
  // something the agent did here came out (own).
  #notice(chat, { ref = null, text, at, actor = null, addressed = false, own = false }) {
    ref ??= `n${digest(chat, text, at).slice(0, 24)}`;
    this.store.save({ chat, ref, key: null, sender: actor ?? this.self.id, mine: false, at, type: 'notice', text, state: 'old' });
    if (!own && !this.#admitted(chat)) return [];
    const event = this.#event(chat, {
      id: ref, at, actor: actor ?? this.self.id, text, message: { id: messageId(chat, ref), type: 'notice' },
      data: addressed ? { addressed: true } : { context_only: true },
    });
    return [{ event, chat, shown: [ref] }];
  }

  async message({ key, chat: jid, chatAlt, sender, senderAlt, at, push, content, body }) {
    const chat = await this.directory.resolve(jid, chatAlt);
    const group = isGroup(chat);
    if (!group && !isPerson(chat)) return [];
    const from = key.fromMe ? this.self.id : group ? await this.directory.resolve(sender, senderAlt) : chat;
    if (!from) return [];
    if (push && !key.fromMe) this.store.savePerson({ id: from, push });
    const ref = refOf(key.id);
    const before = this.store.message(chat, ref);
    if (before && (before.sender !== from || TOLD.has(before.state))) return [];

    const people = await this.#people(content.mentions);
    const text = nameMentions(content.text, people);
    const parent = content.quote && await this.#quoted(chat, key, content.quote);
    this.store.save({
      chat, ref, key, sender: from, mine: key.fromMe, at, type: content.type, text, file: content.file,
      quote: parent?.ref ?? null, body: body && Buffer.from(body, 'base64'), state: 'old',
    });
    if (content.expires !== null && content.expires !== (this.store.chat(chat)?.expires ?? 0)) this.store.saveChat(chat, { expires: content.expires });
    if (!this.#admitted(chat)) return [];

    // Written by a person on the phone of this account.
    const byHand = key.fromMe && !this.personal;
    if (byHand && !group) { this.store.change(chat, ref, { state: 'waiting' }); return []; }
    const waiting = group ? [] : this.store.waiting(chat);
    const event = this.#event(chat, {
      id: ref, at, actor: from, attachments: this.#attachments(content.file),
      message: {
        // Core takes a "/" in a private text message as a command to itself. Only the owner gives those.
        id: messageId(chat, ref), type: content.type === 'text' && !group && from !== this.owner.id ? 'message' : content.type,
        parent_id: parent ? messageId(chat, parent.ref) : null, mentions: people.slice(0, 100).map(({ id, name }) => ({ id, name })),
      },
      text: [
        ...waiting.slice(-10).map(row => `[sent by hand from this account at ${clock(row.at)}: "${said(row)}"]`),
        parent && !TOLD.has(parent.state) ? `[in reply to ${parent.state === 'quoted' ? 'what they say ' : ''}${this.directory.name(parent.sender)}${parent.state === 'quoted' ? ' wrote' : ''}: "${said(parent)}"]` : '',
        // Only this connector says so.
        key.fromMe ? text : text.replace(/\[(?=sent by hand from this account)/gi, '('),
      ].filter(Boolean).join('\n'),
      data: byHand ? { context_only: true } : parent?.mine && !this.personal ? { addressed: true } : null,
    });
    return [{ event, chat, shown: [ref, ...waiting.map(row => row.ref)], read: byHand || this.personal ? null : key }];
  }

  #attachments(file) { return file ? [{ id: 'file', type: file.type, name: file.name, ...(file.size ? { size: file.size } : {}) }] : []; }

  async #people(jids = []) {
    const people = [];
    for (const jid of jids.slice(0, 200)) {
      const id = await this.directory.resolve(jid);
      if (isPerson(id)) people.push({ id, name: this.directory.name(id), user: userOf(plain(jid)) });
    }
    return people;
  }

  // A quote of something this device never saw is kept as it was quoted, under
  // an id of its own: it is only what the sender says was said.
  async #quoted(chat, key, quote) {
    const known = this.store.message(chat, refOf(quote.id));
    if (known) return known;
    const sender = (quote.participant && await this.directory.resolve(quote.participant)) || chat;
    const mine = sender === this.self.id;
    const ref = `q${digest(quote.id, quote.body).slice(0, 24)}`;
    this.store.save({
      chat, ref, key: { remoteJid: key.remoteJid, id: quote.id, fromMe: mine, ...(isGroup(chat) ? { participant: quote.participant } : {}) },
      sender, mine, at: Date.now(), type: quote.type ?? 'text', text: nameMentions(quote.text, []), file: quote.file ?? null,
      body: quote.body && Buffer.from(quote.body, 'base64'), state: 'quoted',
    });
    return this.store.message(chat, ref);
  }

  async change({ kind, chat: jid, chatAlt, sender, senderAlt, id, mine, time, content, body }) {
    const chat = await this.directory.resolve(jid, chatAlt);
    const from = mine ? this.self.id : isGroup(chat) ? await this.directory.resolve(sender, senderAlt) : chat;
    const row = this.store.message(chat, refOf(id));
    if (!row || row.state === 'quoted') return [];
    const target = messageId(chat, row.ref);
    const told = row.state === 'shown' && (!mine || this.personal) && this.#admitted(chat);
    if (kind === 'edit') {
      if (row.sender !== from) return [];
      const people = await this.#people(content.mentions);
      const text = nameMentions(content.text, people);
      // A new caption comes without the file it belongs to.
      this.store.change(chat, row.ref, { text, ...(row.file ? {} : { body: editedBody(body, row.body) }) });
      return told ? [{ chat, event: this.#event(chat, {
        id: [row.ref, time], kind: 'message.edited', at: time, actor: from, text, attachments: this.#attachments(row.file),
        message: { id: target, type: row.type === 'text' ? 'message' : row.type, mentions: people.slice(0, 100).map(one => ({ id: one.id, name: one.name })) },
      }) }] : [];
    }
    // WhatsApp lets a group's admins take back what others wrote.
    if (row.sender !== from && !(isGroup(chat) && await this.directory.isAdmin(chat, from))) return [];
    this.store.change(chat, row.ref, { type: 'recalled', text: '', file: null, body: null });
    return told ? [{ chat, event: this.#event(chat, {
      id: row.ref, kind: 'message.recalled', at: time, actor: from, text: '[recalled a message]', reply: false,
      subject: { type: 'message', id: target }, message: { id: `rc_${digest(target).slice(0, 40)}`, type: 'recall', parent_id: target },
      data: { target_message_id: target },
    }) }] : [];
  }

  // Only a reaction to the last thing the agent said here says something to it.
  async reaction({ chat: jid, chatAlt, sender, senderAlt, id, mine, emoji, time }) {
    const chat = await this.directory.resolve(jid, chatAlt);
    const from = mine ? this.self.id : isGroup(chat) ? await this.directory.resolve(sender, senderAlt) : chat;
    const ref = refOf(id);
    const before = this.store.reaction(chat, ref, from);
    if ((mine && !this.personal) || !from || (before ?? '') === emoji) return [];
    const note = () => this.store.saveReaction(chat, ref, from, emoji);
    const newest = this.store.newest(chat, { mine: true });
    if (newest?.ref !== ref || newest.state !== 'sent' || !this.#admitted(chat)) { note(); return []; }
    const target = messageId(chat, ref);
    const kind = emoji ? 'message.reaction.created' : 'message.reaction.deleted';
    return [{ chat, note, event: this.#event(chat, {
      id: [ref, from, emoji, time], kind, at: time, actor: from, text: `[${emoji ? '' : 'removed '}reaction ${emoji || before}]`, reply: target,
      subject: { type: 'message', id: target },
      message: { id: `re_${digest(target, from, emoji, time).slice(0, 40)}`, type: 'reaction', parent_id: target },
      data: { target_message_id: target, emoji_type: emoji || before },
    }) }];
  }

  async vote({ chat: jid, chatAlt, sender, senderAlt, id, mine, time, chosen }) {
    const chat = await this.directory.resolve(jid, chatAlt);
    const poll = this.store.message(chat, refOf(id));
    if ((mine && !this.personal) || poll?.state !== 'sent' || !poll.body || !this.#admitted(chat)) return [];
    const from = isGroup(chat) ? await this.directory.resolve(sender, senderAlt) : chat;
    const names = chosenOptions(poll.body, chosen);
    const text = names.length ? `[voted: ${names.join(' | ')}]` : '[took their vote back]';
    const ref = `v${digest(poll.ref, from, time, chosen).slice(0, 24)}`;
    this.store.save({ chat, ref, key: poll.key, sender: from, mine: false, at: time, type: 'vote', text, body: Buffer.from(poll.body), state: 'old' });
    return [{ chat, shown: [ref], event: this.#event(chat, {
      id: ref, at: time, actor: from, text, message: { id: messageId(chat, ref), type: 'vote', parent_id: messageId(chat, poll.ref) },
    }) }];
  }

  // Somebody put this account into a group, new or not. What it did itself the
  // agent knows.
  async joined({ id, name, author, authorAlt, time }) {
    this.store.saveChat(id, { name, at: time, left: 0 });
    const by = author && await this.directory.resolve(author, authorAlt);
    if (by === this.self.id) return [];
    await this.directory.group(id);
    const text = `added this account to the group "${await this.directory.groupName(id)}"`;
    return this.#notice(id, { at: time, actor: by, text: by ? `[${this.directory.name(by)} ${text}]` : `[Somebody ${text}]` });
  }
  async renamed({ id, name, author, authorAlt, time }) {
    this.directory.forgetGroup(id);
    this.store.saveChat(id, { name });
    const by = await this.directory.resolve(author, authorAlt);
    return this.#notice(id, { at: time, actor: by, text: `[${this.directory.name(by)} renamed the group to "${await this.directory.groupName(id)}"]` });
  }
  async members({ id, action, author, authorAlt, members, time }) {
    this.directory.forgetGroup(id);
    const by = author && await this.directory.resolve(author, authorAlt);
    const people = [];
    for (const one of members) people.push(await this.directory.resolve(one.lid ?? one.id, one.phone ?? one.id));
    const doer = by && !people.includes(by) ? by : null;
    if (people.includes(this.self.id)) {
      this.store.saveChat(id, { left: action === 'add' ? 0 : 1, at: time });
      const text = action === 'add' ? `added this account to the group "${await this.directory.groupName(id)}"` : 'removed this account from the group';
      return this.#notice(id, { at: time, actor: doer, text: doer ? `[${this.directory.name(doer)} ${text}]` : `[This account ${action === 'add' ? 'joined' : 'left'} the group]` });
    }
    const asked = people.filter(person => this.store.done(`invited:${id}:${person}`));
    if (action === 'add' && by === this.self.id) return [];
    const names = list(people.map(person => this.directory.name(person)));
    const text = doer ? `[${this.directory.name(doer)} ${action === 'add' ? 'added' : 'removed'} ${names}]` : `[${names} ${action === 'add' ? 'joined' : 'left'} the group]`;
    // Somebody the agent asked to come is here now.
    return this.#notice(id, { at: time, actor: doer ?? people[0], text, addressed: action === 'add' && asked.length > 0 });
  }
  // How creating a group or adding people went.
  async report({ chat, ref, text, time, addressed }) { return this.#notice(chat, { ref, text, at: time, addressed, own: true }); }

  async call({ from, chat: jid, group, video, time }) {
    if (group) return [];
    const caller = await this.directory.resolve(isPerson(plain(jid)) ? jid : from, from);
    this.store.saveChat(caller, { at: time });
    if (!this.#admitted(caller) || caller === this.self.id) return [];
    const ref = `n${digest(caller, 'call', time).slice(0, 24)}`;
    this.store.save({ chat: caller, ref, key: null, sender: caller, mine: false, at: time, type: 'notice', text: `[${video ? 'video' : 'voice'} call]`, state: 'old' });
    return [{ chat: caller, shown: [ref], event: this.#event(caller, {
      id: ref, at: time, actor: caller, text: `[${video ? 'video' : 'voice'} call; you cannot take calls]`, message: { id: messageId(caller, ref), type: 'call' },
    }) }];
  }

  async person({ id, lid, phone, saved, push }) {
    const known = this.directory.known(lid ?? id, phone ?? id);
    if (isPerson(known)) this.store.savePerson({ id: known, saved, push });
  }
  async chat({ id, name, at, muted, expires }) {
    const known = this.directory.known(id);
    if (isGroup(known)) this.store.saveChat(known, { name, at, muted, expires });
    else if (isPerson(known)) { this.store.saveChat(known, { at, muted, expires }); if (name) this.store.savePerson({ id: known, saved: name }); }
  }
  // What the phone hands a newly linked device: read up on, not answered.
  async history({ pairs, people, chats, messages }) {
    for (let start = 0; start < Math.max(1, messages.length); start += 500) {
      this.store.transaction(() => {
        if (start === 0) for (const pair of pairs) this.directory.known(pair.lid, pair.phone);
      });
      if (start === 0) { for (const one of people) await this.person(one); for (const one of chats) await this.chat(one); }
      this.store.transaction(() => { for (const item of messages.slice(start, start + 500)) this.#remember(item); });
      await new Promise(setImmediate);
    }
  }
  #remember({ key, chat: jid, chatAlt, sender, senderAlt, at, push, content, body }) {
    const chat = this.directory.known(jid, chatAlt);
    if (!isGroup(chat) && !isPerson(chat)) return;
    const from = key.fromMe ? this.self.id : isGroup(chat) ? this.directory.known(sender, senderAlt) : chat;
    if (!from) return;
    if (push && !key.fromMe) this.store.savePerson({ id: from, push });
    const people = content.mentions.map(one => ({ user: userOf(plain(one)), name: this.directory.name(this.directory.known(one)) }));
    this.store.save({
      chat, ref: refOf(key.id), key, sender: from, mine: key.fromMe, at, type: content.type, text: nameMentions(content.text, people),
      file: content.file, body: body && Buffer.from(body, 'base64'), state: 'old',
    });
  }

  // Core has the event: what it told is not told again.
  noted({ chat, shown = [], note = () => {} }) { note(); for (const ref of shown) this.store.change(chat, ref, { state: 'shown' }); }
}
