// SPDX-License-Identifier: AGPL-3.0
// One Telegram bot as a connector: passes on what comes in, and does what the agent asks.
import { setTimeout as sleep } from 'node:timers/promises';
import { identify, Intake, openApp } from './app.mjs';
import { Refusal } from './bridge.mjs';
import { within } from './directory.mjs';
import { Files } from './files.mjs';
import { Inbound } from './inbound.mjs';
import { Outbound } from './outbound.mjs';

const DAY = 86_400_000;

export class Client {
  #emit = null;
  #pumping = null;
  #timer = null;
  #stopped = new AbortController();

  constructor({ state, env = process.env, host, logger, retention = 90 * DAY, tuning = {} }) { Object.assign(this, { state, env, host, logger, retention, tuning }); }

  get operations() { return this.outbound?.operations ?? {}; }

  async check() {
    if (!this.app) {
      this.app = openApp({ ...this, ...this.tuning });
      const shared = { ...this.app, logger: this.logger };
      this.files = new Files(shared);
      this.inbound = new Inbound({ ...shared, stopped: this.#stopped.signal });
      this.outbound = new Outbound({ ...shared, files: this.files, ...this.tuning.outbound });
    }
    await identify(this.app);
    const { owner, self } = this.app.directory;
    if (!owner) throw new Refusal('Nobody is paired with this bot yet. Run: ovsa login telegram-bot <instance>');
    return { nickname: self.name, self: { id: self.id }, owner: { id: owner.id, target: { chat_id: owner.id } } };
  }

  async start(emit, fail) {
    this.#emit = emit;
    this.#tidy();
    this.#pump();
    this.receiving = this.#receive().catch(error => {
      this.logger.error('not_receiving', { error });
      if (!this.stopping) void fail(error instanceof Refusal ? error.message : 'The connection to Telegram was lost');
    });
  }
  // A sign-in may be receiving still. It is over in ten minutes.
  async #receive() {
    for (let tries = 0; !this.stopping && !(this.release = this.app.lock()); tries += 1) {
      if (tries === 330) throw new Refusal('Another process is using this bot');
      await sleep(this.tuning.takeOver ?? 2000);
    }
    if (this.stopping) return void this.release?.();
    // The sign-in has kept what came in meanwhile.
    this.#pump();
    await new Intake({ app: this.app, logger: this.logger, staged: () => this.#pump(), wait: this.tuning.wait }).run(this.#stopped.signal);
  }

  // Passes events on in the order they came, each until Core has it.
  #pump() {
    if (!this.#emit || this.#pumping) return;
    this.#pumping = this.#drain().then(() => true, error => { this.logger.error('events_stopped', { error }); return false; }).then(more => {
      this.#pumping = null;
      if (more && this.#emit && this.app.store.staged()) this.#pump();
    });
  }
  async #drain() {
    const { store } = this.app;
    for (let next; this.#emit && (next = store.staged());) {
      const rest = await this.#album(next);
      if (!this.#emit) return;
      let items = [];
      try { items = this.inbound.handle(next.value, rest.map(one => one.value)); } catch (error) { this.logger.warn('event_skipped', { kind: Object.keys(next.value)[1], error }); }
      for (const item of items) {
        await this.#emit(item.event);
        this.inbound.noted(item);
      }
      for (const { seq } of [next, ...rest]) store.unstage(seq);
    }
  }
  // The pictures of an album come one by one, close together.
  async #album({ seq, value: { message, channel_post: post } }) {
    const { media_group_id: album, chat } = message ?? post ?? {};
    if (!album) return [];
    await sleep(this.tuning.album ?? 1000);
    return this.app.store.stagedAlbum(chat.id, album).filter(one => one.seq !== seq);
  }

  #tidy() {
    const before = Date.now() - this.retention;
    this.app.store.prune(before);
    this.files.prune(before);
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#tidy(), DAY).unref();
  }

  // What comes in from here on waits on disk for the next start.
  async pause() { this.#emit = null; await this.#pumping; }

  async stop() {
    this.stopping ??= (async () => {
      clearTimeout(this.#timer);
      this.#stopped.abort();
      this.outbound?.stop();
      await within(3000, Promise.all([this.pause(), this.receiving]));
      this.app?.store.close();
      this.release?.();
    })();
    return this.stopping;
  }
}
