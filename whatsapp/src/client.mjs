// SPDX-License-Identifier: AGPL-3.0
// One WhatsApp account as a connector: signs on, passes on what comes in, and
// does what the agent asks.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { currentVersion, ended, openDevice, OUTDATED, Sessions, signedOut, statusOf } from './account.mjs';
import { Refusal } from './bridge.mjs';
import { Directory, within } from './directory.mjs';
import { phoneJid, phoneNumber, refOf } from './ids.mjs';
import { Inbound } from './inbound.mjs';
import { Outbound } from './outbound.mjs';
import { decode, receive } from './receive.mjs';
import { Store } from './store.mjs';

const DAY = 86_400_000;
const BUSY = 'Another process is using this WhatsApp sign-in';

export class Client {
  #emit = null;
  #fail = null;
  #pumping = null;
  #waiting = new Set();
  #connected = false;
  #lost = null;
  #timer = null;

  constructor({ state, env = process.env, logger, retention = 90 * DAY, open = openDevice, tuning = {} }) {
    Object.assign(this, { logger, retention, open, tuning });
    this.sessions = new Sessions(state);
    this.ownerPhone = phoneNumber(env.WHATSAPP_OWNER_PHONE);
  }

  get operations() { return this.outbound?.operations ?? {}; }

  async check() {
    if (!this.ownerPhone) throw new Refusal('WHATSAPP_OWNER_PHONE needs the country code, such as +12025550143');
    const login = this.sessions.current();
    if (!login) throw new Refusal('Not signed in to WhatsApp. Run: ovsa login whatsapp <instance>');
    // `ovsa connector on` also checks while the instance is running.
    for (let tries = 0; !this.device && !await this.#connect(login); tries += 1) {
      const owner = this.#knownOwner(login);
      if (owner) return this.#identity(login, owner);
      if (tries === 20) throw new Refusal(BUSY);
      await sleep(this.tuning.again ?? 1000);
    }
    return this.#identity(this.directory.self, this.directory.owner);
  }
  #knownOwner(login) {
    if (login.phone === this.ownerPhone) return login;
    const store = new Store(this.sessions.chats(login.id));
    try { return store.done(`owner:${this.ownerPhone}`); } finally { store.close(); }
  }
  #identity(self, owner) {
    return { nickname: self.name, self: { id: self.id }, owner: { id: owner.id, target: { chat_id: owner.id } } };
  }

  // False when another process of this instance holds the sign-in.
  async #connect(login) {
    const release = this.sessions.lock(login);
    if (!release) return false;
    this.release = release;
    try {
      this.sessions.clean(login);
      this.store = new Store(this.sessions.chats(login.id));
      const { id, lid = null, phone = null, name } = login;
      const self = { id, lid, phone, name };
      const owner = phone === this.ownerPhone ? self : { id: null, lid: null, phone: this.ownerPhone, name: null };
      this.directory = new Directory({ store: this.store, socket: null, self, owner });
      await this.#signOn(login);
      if (!owner.id) Object.assign(owner, await this.#findOwner());
      const online = () => this.#online();
      this.inbound = new Inbound({ store: this.store, directory: this.directory, self, owner });
      this.outbound = new Outbound({
        store: this.store, directory: this.directory, self, owner, socket: this.device.socket, logger: this.logger, online,
        media: this.sessions.media, report: report => this.#stage('report', report), ...this.tuning,
      });
      void this.#readGroups();
      return true;
    } catch (error) { await this.stop(); throw error; }
  }

  async #signOn(login) {
    for (let version, tries = 0; ; tries += 1) {
      const device = await this.open({
        file: this.sessions.session(login.session), logger: this.logger, version,
        getMessage: async key => {
          const row = this.store.message(this.directory.known(key.remoteJid, key.remoteJidAlt), refOf(key.id ?? ''));
          return row?.body && row.mine === Boolean(key.fromMe) ? decode(row.body) : undefined;
        },
        cachedGroupMetadata: async id => this.directory.cachedGroup(id), scheduledMessageCache: this.store.cache('scheduled'),
      });
      this.device = device;
      this.directory.socket = device.socket;
      receive(device.socket, (kind, value) => this.#stage(kind, value), this.logger);
      // Whom a message to a group is encrypted for must never be an old list.
      const forget = id => this.directory.forgetGroup(id);
      device.socket.ev.on('group-participants.update', ({ id }) => forget(id));
      device.socket.ev.on('groups.update', groups => groups.forEach(({ id }) => forget(id)));
      device.socket.ev.on('groups.dirty', ids => ids.forEach(forget));
      device.socket.ev.on('connection.update', update => this.#connection(update, login));
      try { return await this.#inTime(device.socket.connect()); } catch (error) {
        this.device = null;
        await device.close();
        if (statusOf(error) === OUTDATED && !tries && (version = await currentVersion())) { this.#lost = null; continue; }
        if (error instanceof Refusal) throw error;
        this.logger.warn('not_connected', { error });
        throw new Refusal(ended(error) ?? 'WhatsApp could not be reached');
      }
    }
  }
  async #inTime(connecting) {
    const late = Symbol('late');
    connecting.catch(() => {});
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, this.tuning.signOn ?? 20_000, late); });
    try { if (await Promise.race([connecting, timeout]) === late) throw new Refusal('WhatsApp did not answer in time'); } finally { clearTimeout(timer); }
  }

  #connection({ connection, lastDisconnect }, login) {
    if (connection === 'open') {
      this.#connected = true;
      for (const resolve of this.#waiting) resolve(true);
      this.#waiting.clear();
    }
    if (connection !== 'close') return;
    this.#connected = false;
    const error = lastDisconnect?.error;
    if (!ended(error) || this.stopping) return;
    this.#lost = ended(error);
    if (signedOut(error)) this.sessions.forget(login);
    if (this.#fail) void this.#fail(this.#lost);
  }
  async #online() {
    if (this.#connected) return;
    const back = new Promise(resolve => this.#waiting.add(resolve));
    if (!await within(this.tuning.patience ?? 20_000, back, false)) throw new Refusal('WhatsApp is not connected at the moment');
  }

  // The owner by private id where WhatsApp tells it: that is how their messages come in.
  async #findOwner() {
    const key = `owner:${this.ownerPhone}`;
    const known = this.store.done(key);
    if (known) return known;
    // Numbers that are not on WhatsApp are missing in the answer. Null is no answer.
    const answer = await within(6000, this.device.socket.onWhatsApp(phoneJid(this.ownerPhone)));
    const found = answer?.[0];
    if (answer && !found?.exists) throw new Refusal('WHATSAPP_OWNER_PHONE is not a number on WhatsApp');
    const id = await this.directory.resolve(found?.lid ?? found?.jid ?? phoneJid(this.ownerPhone), phoneJid(this.ownerPhone));
    const owner = { id: id ?? phoneJid(this.ownerPhone) };
    return owner.id.endsWith('@lid') ? this.store.finish(key, owner) : owner;
  }

  async #readGroups() {
    try {
      const groups = await this.device.socket.groupFetchAllParticipating();
      if (!this.store) return;
      this.store.transaction(() => {
        for (const chat of this.store.chats()) if (chat.id.endsWith('@g.us') && !groups[chat.id]) this.store.saveChat(chat.id, { left: 1 });
        for (const group of Object.values(groups)) this.directory.setGroup(group);
      });
    } catch (error) { if (!this.stopping) this.logger.warn('groups_not_read', { error }); }
  }

  async start(emit, fail) {
    this.#emit = emit;
    this.#fail = fail;
    if (this.#lost) return void fail(this.#lost);
    // Core starts this connector again in a moment.
    if (!this.device) throw new Refusal(BUSY);
    this.#tidy();
    this.#pump();
  }

  #stage(kind, value) {
    this.store.stage(kind, value);
    this.#pump();
  }
  // Passes events on in the order they came, each until Core has it.
  #pump() {
    if (!this.#emit || !this.inbound || this.#pumping) return;
    this.#pumping = this.#drain().then(() => true, error => { this.logger.error('events_stopped', { error }); return false; }).then(more => {
      this.#pumping = null;
      if (more && this.#emit && this.store.staged()) this.#pump();
    });
  }
  async #drain() {
    for (let next; this.#emit && (next = this.store.staged()); this.store.unstage(next.seq)) {
      let items = [];
      try { items = await this.inbound.handle(next.kind, next.value); } catch (error) { this.logger.warn('event_skipped', { kind: next.kind, error }); }
      for (const item of items) {
        await this.#emit(item.event);
        this.inbound.noted(item);
        if (item.read) void within(10_000, this.device.socket.readMessages([item.read]));
      }
    }
  }

  #tidy() {
    const before = Date.now() - this.retention;
    this.store.prune(before);
    for (const name of fs.readdirSync(this.sessions.media)) {
      const file = path.join(this.sessions.media, name);
      if (fs.statSync(file).mtimeMs < before) fs.rmSync(file, { force: true });
    }
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#tidy(), DAY).unref();
  }

  // What comes in from here on waits on disk for the next start.
  async pause() { this.#emit = null; await this.#pumping; }

  async stop() {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      clearTimeout(this.#timer);
      this.outbound?.stop();
      await within(2000, this.pause());
      await within(2500, this.device?.close());
      this.store?.close();
      this.release?.();
    })();
    return this.stopping;
  }
}
