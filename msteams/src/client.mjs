// SPDX-License-Identifier: AGPL-3.0
// One Teams bot as a connector: passes on what comes in, and does what the agent asks.
import { BOT } from './account.mjs';
import { Intake, openApp, openTransport } from './app.mjs';
import { Refusal } from './bridge.mjs';
import { within } from './directory.mjs';
import { Files } from './files.mjs';
import { History } from './history.mjs';
import { Inbound } from './inbound.mjs';
import { Outbound } from './outbound.mjs';

const DAY = 86_400_000;

export class Client {
  #emit = null;
  #pumping = null;
  #timer = null;

  constructor({ state, env = process.env, hosts, logger, retention = 90 * DAY, tuning = {} }) { Object.assign(this, { state, env, hosts, logger, retention, tuning }); }

  get operations() { return this.outbound?.operations ?? {}; }

  async check() {
    if (!this.app) {
      this.app = openApp(this);
      const shared = { ...this.app, logger: this.logger };
      const files = new Files(shared);
      const history = new History(shared);
      this.files = files;
      this.inbound = new Inbound({ ...shared, files, history, report: record => this.#stage(record) });
      this.outbound = new Outbound({ ...shared, files, history, ...this.tuning.outbound });
    }
    const { account, directory } = this.app;
    await account.token(BOT);
    const { owner, self } = directory;
    if (!owner) throw new Refusal('Nobody is paired with this bot yet. Run: ovsa login msteams <instance>');
    return { nickname: self.name, self: { id: self.id }, owner: { id: owner.id, target: { chat_id: owner.chat } } };
  }

  async start(emit, fail) {
    this.#emit = emit;
    this.#tidy();
    this.#pump();
    void this.#connect(fail).catch(error => {
      this.logger.error('not_started', { error });
      if (!this.stopping) void fail(error instanceof Refusal ? error.message : 'The connection to Teams could not be opened');
    });
  }
  // A sign-in may be using the sockets still. It is over in ten minutes.
  async #connect(fail) {
    for (let tries = 0; !this.stopping && !(this.release = this.app.lock()); tries += 1) {
      if (tries === 330) throw new Refusal('Another process is using this bot');
      await new Promise(resolve => { setTimeout(resolve, this.tuning.takeOver ?? 2000); });
    }
    if (this.stopping) return void this.release?.();
    // The sign-in has kept what came in meanwhile.
    this.#pump();
    const intake = new Intake({ app: this.app, logger: this.logger, staged: () => this.#pump() });
    this.transport = openTransport({ account: this.app.account, logger: this.logger, deliver: intake.deliver, refused: fail, times: this.tuning.times });
    await this.transport.start();
    this.logger.info('connected');
  }

  #stage(record) {
    if (this.stopping) return;
    this.app.store.stage(record);
    this.#pump();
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
    for (let next; this.#emit && (next = store.staged()); store.unstage(next.seq)) {
      let items = [];
      try { items = await this.inbound.handle(next.value); } catch (error) { this.logger.warn('event_skipped', { kind: next.value.type, error }); }
      for (const item of items) {
        await this.#emit(item.event);
        this.inbound.noted(item);
      }
    }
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
      this.transport?.stop();
      this.outbound?.stop();
      await within(3000, this.pause());
      this.app?.store.close();
      this.release?.();
    })();
    return this.stopping;
  }
}
