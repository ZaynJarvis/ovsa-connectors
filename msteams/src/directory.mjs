// SPDX-License-Identifier: AGPL-3.0
// Who is who and what is where: people, private chats, groups and channels.
import { Refusal } from './bridge.mjs';
import { chatId, isGuid, isPerson, parseMessageId } from './ids.mjs';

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
const KEPT = 600_000;

export class Directory {
  #members = new Map();

  constructor({ store, account, api }) { Object.assign(this, { store, account, api }); }

  get self() { return { id: this.account.id, name: clean(this.store.setting('self')?.name) || 'bot' }; }
  get owner() { return this.store.setting('owner'); }

  // One id per person, noted with what Teams says about them.
  person(who) {
    const { id, aadObjectId, objectId, name, tenantId, userRole } = who ?? {};
    const native = String(id ?? '');
    if (native.toLowerCase() === this.account.id) return this.account.id;
    const known = [aadObjectId, objectId, native].find(isGuid)?.toLowerCase();
    const person = known ?? this.store.personByNative(native)?.id ?? native;
    if (!person) return null;
    const outside = ['guest', 'anonymous'].includes(String(userRole).toLowerCase()) ? true : tenantId ? tenantId.toLowerCase() !== this.account.tenantId : null;
    this.store.savePerson({ id: person, native: native.startsWith('29:') ? native : null, name: clean(name), outside });
    return person;
  }
  name(id) {
    if (id === this.account.id) return this.self.name;
    return this.store.person(id)?.name || `user-${id.slice(-4)}`;
  }

  // The chat an activity belongs to, noted with all it takes to write there.
  chat({ conversation, channelData, serviceUrl, from }) {
    const data = channelData ?? {};
    const native = conversation.id.replace(/;messageid=.*$/i, '');
    const service = String(serviceUrl ?? '').replace(/\/+$/, '') || this.account.hosts.service;
    const channel = data.channel?.id ?? (conversation.conversationType === 'channel' ? native : null);
    if (channel) {
      const team = data.team?.id ?? null;
      if (team) this.store.saveTeam({ id: team, name: clean(data.team.name), directory: data.team.aadGroupId ?? null });
      return this.store.saveChat({ id: chatId('channel', channel), kind: 'channel', native: channel, threads: channel, service, team, name: clean(data.channel?.name), left: 0 });
    }
    const threads = data.replyChain?.id ? data.chat?.id ?? null : null;
    if (conversation.conversationType === 'groupChat' || conversation.isGroup) {
      return this.store.saveChat({ id: chatId('group', native), kind: 'group', native, threads, service, name: clean(conversation.name), left: 0 });
    }
    const person = conversation.conversationType === 'personal' ? this.person(from) : null;
    if (!person || person === this.account.id) return null;
    return this.store.saveChat({ id: chatId('p2p', person), kind: 'p2p', native, threads, service, person, left: 0 });
  }

  // A chat by its id, or the private chat with somebody by theirs.
  async find(id) {
    const text = String(id ?? '').trim();
    const chat = this.store.chat(text);
    if (chat) return chat;
    if (!isPerson(text)) throw new Refusal(`No Teams chat ${text}. Use a chat id, or a person's user_id for a private chat`);
    return this.#open(isGuid(text) ? text.toLowerCase() : text);
  }
  async #open(person) {
    const known = this.store.chat(chatId('p2p', person));
    if (known && !known.left) return known;
    const service = this.store.chats()[0]?.service ?? this.account.hosts.service;
    const tenant = { id: this.account.tenantId };
    const member = { id: this.store.person(person)?.native ?? person };
    try {
      const { id: native } = await this.api.call('POST', `${service}/v3/conversations`, {
        body: { isGroup: false, bot: { id: this.account.id }, members: [member], tenantId: tenant.id, channelData: { tenant } },
      });
      return this.store.saveChat({ id: chatId('p2p', person), kind: 'p2p', native, service, person, left: 0 });
    } catch (error) {
      if (error.status === 403) throw new Refusal('This person has not installed the app, so it cannot write to them first');
      throw error;
    }
  }
  place(id) {
    const parsed = parseMessageId(id);
    const chat = parsed && this.store.chat(parsed.chat);
    if (!chat) throw new Refusal('No such Teams message here');
    return { chat, ref: parsed.ref };
  }
  message(id) {
    const { chat, ref } = this.place(id);
    const row = this.store.message(chat.id, ref);
    if (!row) throw new Refusal('No such Teams message here');
    return { chat, row };
  }

  // Everybody Teams lists for a chat; complete is false when there are more. Where
  // an older list will do, nobody waits for the new one.
  async members(chat, { older = false } = {}) {
    const kept = this.#members.get(chat.id);
    if (kept?.until > Date.now()) return kept.list;
    const entry = { until: Date.now() + KEPT, list: this.#list(chat) };
    this.#members.set(chat.id, entry);
    entry.list.catch(() => { entry.until = Date.now() + 60_000; if (kept) entry.list = kept.list; });
    return older && kept ? kept.list : entry.list;
  }
  forgetMembers(chat) { this.#members.delete(chat.id); }
  async #list(chat) {
    const people = [];
    let next = null;
    for (let page = 0; page < 10; page += 1) {
      const query = new URLSearchParams({ pageSize: '500', ...(next ? { continuationToken: next } : {}) });
      const answer = await this.api.call('GET', `${chat.service}/v3/conversations/${encodeURIComponent(chat.native)}/pagedMembers?${query}`);
      this.store.transaction(() => { for (const member of answer.members ?? []) people.push(this.person(member)); });
      next = answer.continuationToken;
      if (!next) break;
    }
    return { people: [...new Set(people)].filter(id => id && id !== this.account.id), complete: !next };
  }
  // Somebody an event names only in part.
  async meet(chat, member) {
    const native = String(member?.id ?? '');
    if (!native || native.toLowerCase() === this.account.id) return native ? this.account.id : null;
    const complete = member.name && member.aadObjectId;
    const known = complete || this.store.personByNative(native)?.name || (isGuid(native) && this.store.person(native.toLowerCase())?.name);
    const found = known ? null : await within(3000, this.api.call('GET', `${chat.service}/v3/conversations/${encodeURIComponent(chat.native)}/members/${encodeURIComponent(native)}`));
    return this.person({ ...member, ...(found?.id ? found : {}) });
  }

  // Whether people from elsewhere read along; undefined where Teams does not say.
  async external(chat) {
    if (chat.person && chat.person === this.owner?.id) return false;
    const list = await within(5000, this.members(chat, { older: true }));
    if (!list) return undefined;
    const outside = list.people.map(id => this.store.person(id)?.outside ?? null);
    if (outside.includes(1)) return true;
    return list.complete && !outside.includes(null) ? false : undefined;
  }

  // A person in a chat by name or id, or "owner".
  async lookUp(reference, chat) {
    const text = String(reference ?? '').trim();
    if (same(text) === 'owner' && this.owner) return this.owner.id;
    if (isPerson(text)) return isGuid(text) ? text.toLowerCase() : this.store.personByNative(text)?.id ?? text;
    const called = people => people.filter(id => id !== this.account.id && same(this.store.person(id)?.name) === same(text));
    let found = called(this.store.speakers(chat.id));
    if (!found.length) found = called((await this.members(chat)).people);
    if (found.length > 1) throw new Refusal(`"${text}" is the name of ${found.length} people here: ${found.slice(0, 5).join(', ')}. Use the id`);
    if (!found.length) throw new Refusal(`Nobody in this chat is called "${text}"`);
    return found[0];
  }

  // The channels of a team, so the agent can write where nobody has written yet.
  async readTeam(team, service) {
    const known = this.store.team(team);
    if (known?.read > Date.now() - KEPT) return known;
    const url = `${service}/v3/teams/${encodeURIComponent(team)}`;
    const [about, list] = await Promise.all([this.api.call('GET', url), this.api.call('GET', `${url}/conversations`)]);
    this.store.saveTeam({ id: team, name: clean(about.name), directory: about.aadGroupId ?? null, read: Date.now() });
    for (const { id, name } of list.conversations ?? []) {
      this.store.saveChat({ id: chatId('channel', id), kind: 'channel', native: id, threads: id, service, team, name: clean(name) || (id === team ? 'General' : ''), left: 0 });
    }
    return this.store.team(team);
  }
  // The names and channels of the teams in the list, as far as they can be had in time.
  async readTeams() {
    const teams = new Map(this.store.chats().filter(chat => chat.team).map(chat => [chat.team, chat.service]));
    await Promise.all([...teams].slice(0, 20).map(([team, service]) => within(8000, this.readTeam(team, service))));
  }

  async title(chat) {
    if (chat.kind === 'p2p') return this.name(chat.person);
    if (chat.kind === 'channel') {
      if (chat.team && !(chat.name && this.store.team(chat.team)?.name)) await within(5000, this.readTeam(chat.team, chat.service));
      const name = this.store.chat(chat.id).name || (chat.native === chat.team ? 'General' : 'a channel');
      return [this.store.team(chat.team)?.name, name].filter(Boolean).join(' / ');
    }
    if (chat.name) return chat.name;
    const people = (await within(5000, this.members(chat)))?.people.map(id => this.name(id)) ?? [];
    return people.length ? `${people.slice(0, 4).join(', ')}${people.length > 4 ? ` and ${people.length - 4} more` : ''}` : 'a group chat';
  }
}
