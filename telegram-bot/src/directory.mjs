// SPDX-License-Identifier: AGPL-3.0
// Who is who and what is where: people, private chats, groups, channels, topics.
import { Refusal } from './bridge.mjs';
import { isPerson, messageId, parseMessageId } from './ids.mjs';

export const within = (ms, promise, otherwise = null) => {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, ms, otherwise); });
  return Promise.race([Promise.resolve(promise).catch(() => otherwise), late]).finally(() => clearTimeout(timer));
};
// A name must not look like a part of the line it stands in.
export const clean = (name, length = 60) => [...String(name ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029[\]=|]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, length).join('');
// The agent is shown the first 40 characters of a name, with "_" for a space. An
// "@" may stand in front.
const same = name => String(name ?? '').trim().replace(/^@+/, '').replace(/\s+/g, '_').slice(0, 39).toLocaleLowerCase().replace(/_+/g, ' ').trim();
const KINDS = { private: 'p2p', group: 'group', supergroup: 'group', channel: 'channel' };
const KEPT = 600_000;

export class Directory {
  #members = new Map();

  constructor({ store, api }) { Object.assign(this, { store, api }); }

  get self() { return this.store.setting('self') ?? {}; }
  get owner() { return this.store.setting('owner'); }

  // Somebody as Telegram describes them: a user, or a chat that writes as itself.
  person(who) {
    if (!who?.id) return null;
    const id = String(who.id);
    const name = clean(who.title ?? [who.first_name, who.last_name].filter(Boolean).join(' '));
    this.store.savePerson({ id, name, username: who.username ?? null, bot: who.is_bot });
    return id;
  }
  sender({ sender_chat: chat, from }) { return this.person(chat ?? from); }
  name(id) {
    if (id === this.self.id) return this.self.name;
    const person = this.store.person(id);
    return person?.name || (person?.username ? `@${person.username}` : `user-${id.slice(-4)}`);
  }

  // A chat as Telegram describes it, noted.
  chat(native, left = 0) {
    const kind = KINDS[native?.type];
    if (!kind) return null;
    const id = String(native.id);
    if (kind === 'p2p') this.person(native);
    return this.store.saveChat({ id, kind, name: clean(native.title), left });
  }
  // A group that became a supergroup goes on under another id.
  now(chat) {
    let at = chat;
    for (let steps = 0; at?.moved && steps < 5; steps += 1) at = this.store.chat(at.moved) ?? this.store.saveChat({ id: at.moved, kind: at.kind, name: at.name });
    return at;
  }

  // Where to write: a chat by its id, a topic of it (chat:topic), the private chat
  // with somebody by their id, or any of these by its public @name.
  async find(id) {
    const text = String(id ?? '').trim();
    const topic = parseMessageId(text);
    if (topic) {
      const { chat, root } = this.place(text);
      if (!root) throw new Refusal(`${text} is not a topic. Use the chat id ${chat.id}`);
      return { chat, root };
    }
    const named = /^@\w{4,32}$/.test(text);
    const target = (named && this.store.personByUsername(text.slice(1))?.id) || text;
    const known = this.now(this.store.chat(target));
    if (known?.left) throw this.#gone(known);
    if (known) return { chat: known, root: null };
    if (!named && !/^-?\d{1,20}$/.test(text)) throw new Refusal(`No Telegram chat ${text}. Use a chat id, or a person's user_id for a private chat`);
    let found;
    try { found = await this.api.call('getChat', { chat_id: target }); } catch (error) {
      if (!/chat not found/i.test(error.description ?? '')) throw error;
      throw named || isPerson(text) ? this.stranger() : new Refusal('The bot is not in this chat');
    }
    // It is noted once something was said there. Telegram also finds people who
    // never wrote to the bot, and public groups it is not in.
    this.person(found);
    return { chat: { id: String(found.id), kind: KINDS[found.type], name: clean(found.title) }, root: null };
  }
  stranger() { return new Refusal(`This person has not written to the bot yet, so it cannot write to them. They can start at https://t.me/${this.self.username}`); }
  #gone(chat) { return new Refusal(chat.kind === 'p2p' ? 'This person has blocked the bot' : 'The bot is no longer in this chat'); }

  // A channel's posts also go to the group that belongs to it. Answers to one there
  // are the comments on it.
  isPost(chat, ref) { return Boolean(this.store.done(`post:${messageId(chat.id, ref)}`)); }
  // A message with the thread it stands in. The first message of a topic may be one
  // the bot never saw.
  place(id) {
    const parsed = parseMessageId(id);
    const chat = parsed && this.store.chat(parsed.chat);
    const row = chat && this.store.message(chat.id, parsed.ref);
    const topic = chat && this.store.topic(chat.id, parsed.ref);
    if (!row && !topic) throw new Refusal('No such Telegram message here');
    return { chat, row, root: row?.root ?? (topic || this.isPost(chat, parsed.ref) ? parsed.ref : null) };
  }
  message(id) {
    const { chat, row, root } = this.place(id);
    if (!row) throw new Refusal('No such Telegram message here');
    return { chat, row, root };
  }

  // Telegram tells a bot who the administrators are and how many people there are.
  // Of the others it knows who has said something.
  async members(chat) {
    if (chat.kind === 'p2p') return { people: [chat.id], complete: true };
    const kept = this.#members.get(chat.id);
    if (!kept || kept.until < Date.now()) {
      const list = Promise.all([this.api.call('getChatAdministrators', { chat_id: chat.id }), this.api.call('getChatMemberCount', { chat_id: chat.id })]);
      this.#members.set(chat.id, { until: Date.now() + KEPT, list });
      list.catch(() => this.#members.delete(chat.id));
    }
    const [admins, count] = await this.#members.get(chat.id).list;
    const people = [...new Set([...admins.map(({ user }) => this.person(user)), ...this.store.speakers(chat.id).filter(id => isPerson(id) && !this.store.hasLeft(chat.id, id))])].filter(id => id !== this.self.id);
    return { people, complete: people.length + 1 >= count };
  }
  forgetMembers(chat) { this.#members.delete(chat.id); }

  // A person in a chat by name, @username or id, or "owner".
  async lookUp(reference, chat) {
    const text = String(reference ?? '').trim();
    if (same(text) === 'owner' && this.owner) return this.owner.id;
    if (isPerson(text)) return text;
    const called = people => people.filter(id => {
      const person = this.store.person(id);
      return id !== this.self.id && [person?.name, person?.username].some(name => name && same(name) === same(text));
    });
    let found = called(this.store.speakers(chat.id));
    if (!found.length) found = called((await this.members(chat)).people);
    if (!found.length) found = [this.store.personByUsername(text.replace(/^@/, ''))?.id].filter(Boolean);
    if (found.length > 1) throw new Refusal(`"${text}" is the name of ${found.length} people here: ${found.slice(0, 5).join(', ')}. Use the id`);
    if (!found.length) throw new Refusal(`Nobody in this chat is known as "${text}"`);
    return found[0];
  }

  title(chat, root = null) {
    const name = chat.kind === 'p2p' ? this.name(chat.id) : chat.name || 'a group';
    return root ? `${name} / ${this.store.topic(chat.id, root)?.name || 'a topic'}` : name;
  }
  // A private chat with somebody else than the owner, or any group, has outsiders.
  external(chat) { return chat.id !== this.owner?.id; }
  topicId(chat, root) { return root && messageId(chat.id, root); }
}
