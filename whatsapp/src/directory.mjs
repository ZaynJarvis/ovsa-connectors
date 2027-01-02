// SPDX-License-Identifier: AGPL-3.0
// Who is who: one id per person, the name they go by, and who is in a group.
import { Refusal } from './bridge.mjs';
import { isGroup, isLid, isPerson, isPhone, phoneJid, phoneNumber, phoneOf, plain, userOf } from './ids.mjs';

export const within = (ms, promise, otherwise = null) => {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(resolve, ms, otherwise); });
  return Promise.race([Promise.resolve(promise).catch(() => otherwise), late]).finally(() => clearTimeout(timer));
};
// Anyone picks their own name, so it must not look like a part of the line.
const clean = name => [...String(name ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029[\]=|]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, 40).join('');
// The agent is shown the first 40 characters of a name, with "_" for a space. An
// "@" may stand in front.
const same = name => String(name ?? '').trim().replace(/^@+/, '').replace(/\s+/g, '_').slice(0, 39).toLocaleLowerCase().replace(/_+/g, ' ').trim();

export class Directory {
  #groups = new Map();
  #pairs = new Map();

  // self and owner: { id, lid, phone, name }. Both keep the id they have here.
  constructor({ store, socket, self, owner }) {
    Object.assign(this, { store, socket, self, owner });
  }

  #learn(lid, phone) {
    if (!phone || this.#pairs.get(lid) === phone) return;
    this.#pairs.set(lid, phone);
    if (this.store.person(phoneJid(phone)) || this.store.chat(phoneJid(phone))) this.store.merge(phoneJid(phone), lid);
    this.store.savePerson({ id: lid, phone });
  }

  // The id of a chat or person from what is known already.
  known(jid, alt = null) {
    const ids = [plain(jid), plain(alt)].filter(Boolean);
    if (!ids.length || isGroup(ids[0])) return ids[0] ?? null;
    const lid = ids.find(isLid);
    const phone = ids.map(phoneOf).find(Boolean) ?? (lid ? this.#pairs.get(lid) ?? this.store.person(lid)?.phone : null) ?? null;
    for (const one of [this.self, this.owner]) {
      if (one.id && (ids.includes(one.id) || ids.includes(one.lid) || (phone && phone === one.phone))) return one.id;
    }
    if (lid) { this.#learn(lid, phone); return lid; }
    return (phone && this.store.personByPhone(phone)?.id) || ids[0];
  }
  async resolve(jid, alt = null) {
    const id = this.known(jid, alt);
    if (!isPhone(id) || id === this.self.id || id === this.owner.id) return id;
    const lid = plain(await within(3000, this.socket.signalRepository?.lidMapping?.getLIDForPN?.(id)));
    if (isLid(lid)) { this.#learn(lid, phoneOf(id)); return lid; }
    this.store.savePerson({ id, phone: phoneOf(id) });
    return id;
  }

  phone(id) {
    for (const one of [this.self, this.owner]) if (one.id === id && one.phone) return one.phone;
    return phoneOf(id) ?? this.store.person(id)?.phone ?? null;
  }
  name(id) {
    const person = this.store.person(id);
    return clean(person?.saved) || clean(person?.push) || (id === this.self.id ? clean(this.self.name) : '')
      || this.phone(id) || `user-${userOf(id).slice(-4)}`;
  }
  // For lists, where two people may share a name.
  label(id) {
    const [name, phone] = [this.name(id), this.phone(id)];
    return phone && phone !== name ? `${name} ${phone}` : name;
  }

  setGroup(metadata) {
    this.#groups.set(metadata.id, metadata);
    for (const { id, lid, phoneNumber } of metadata.participants ?? []) this.known(lid ?? id, phoneNumber ?? id);
    this.store.saveChat(metadata.id, { name: metadata.subject, expires: metadata.ephemeralDuration ?? 0, left: 0 });
    return metadata;
  }
  cachedGroup(id) { return this.#groups.get(id); }
  forgetGroup(id) { this.#groups.delete(id); }
  async group(id) {
    return this.#groups.get(id) ?? within(10_000, this.socket.groupMetadata(id).then(metadata => this.setGroup(metadata)));
  }
  async groupName(id) { return clean(this.store.chat(id)?.name || (await this.group(id))?.subject) || 'this group'; }
  async #participants(group) {
    return ((await this.group(group))?.participants ?? []).map(one => ({ ...one, person: this.known(one.lid ?? one.id, one.phoneNumber ?? one.id) }));
  }
  async isAdmin(group, person) { return (await this.#participants(group)).some(one => one.admin && one.person === person); }
  // A mention names people the way the group itself does, by private id or by number.
  async mentionIn(chat, person) {
    return (isGroup(chat) && plain((await this.#participants(chat)).find(one => one.person === person)?.id)) || person;
  }
  async members(chat) {
    if (!isGroup(chat)) return [...new Set([chat, this.self.id])];
    return [...new Set((await this.#participants(chat)).map(one => one.person))];
  }

  async lookUp(phone) {
    const found = this.known(phoneJid(phone));
    if (!isPhone(found) || found === this.self.id || found === this.owner.id) return found;
    const [result] = await this.socket.onWhatsApp(phoneJid(phone)) ?? [];
    if (!result?.exists) throw new Refusal(`${phone} is not on WhatsApp`);
    return this.resolve(result.lid ?? result.jid, result.jid);
  }

  // Somebody by name, number with country code, id, or "owner". Names count
  // within a chat when one is given.
  async find(reference, chat = null) {
    const text = String(reference ?? '').trim();
    if (same(text) === 'owner') return this.owner.id;
    if (isPerson(text)) return this.resolve(text);
    const phone = phoneNumber(/\+[\d\s().-]{7,}$/.exec(text)?.[0] ?? text);
    if (phone) return this.lookUp(phone);
    const people = chat ? [...new Set([...await this.members(chat), ...this.store.speakers(chat)])] : this.store.people().map(person => person.id);
    // The agent knows names as name() shows them.
    const wanted = same(clean(text));
    const called = show => people.filter(id => wanted && same(clean(show(id))) === wanted);
    const saved = called(id => this.store.person(id)?.saved);
    const own = saved.length ? [] : called(id => this.store.person(id)?.push);
    // Outside a chat only a saved contact counts: anyone can call themselves Bob.
    const matches = saved.length ? saved : own.length || !chat ? own : called(id => this.name(id));
    if (matches.length === 1 && (chat || saved.length)) return matches[0];
    const which = matches.slice(0, 5).map(id => `${this.name(id)} (${this.phone(id) ?? id})`).join(' or ');
    if (matches.length) throw new Refusal(`"${text}" could be ${which}. Use the number or id`);
    throw new Refusal(chat ? `Nobody in this chat is called "${text}"` : `No saved contact is called "${text}". Use the phone number with its country code`);
  }

  // How WhatsApp is asked about a person outside of a chat with them.
  address(id) { const phone = this.phone(id); return phone ? phoneJid(phone) : id; }
}
