// SPDX-License-Identifier: AGPL-3.0
// Socket Mode: Teams delivers over sockets opened from here, so nothing has to
// be reachable from outside. They speak SignalR's JSON protocol.
import { setTimeout as sleep } from 'node:timers/promises';
import { BOT } from './account.mjs';
import { backoff, Refused, retryAfter } from './api.mjs';
import { Refusal } from './bridge.mjs';

// Each region delivers the chats it is home to, over sockets of its own.
const REGIONS = ['amer', 'emea', 'apac'];
const END = '\u001e';
const TIMES = { ready: 30_000, ping: 15_000, silence: 30_000, early: 60_000, overlap: 5000, refused: 600_000, wait: backoff };

// Teams does not promise the case of its field names.
const field = (value, name) => value?.[name] ?? value?.[name[0].toUpperCase() + name.slice(1)];

class Socket {
  id = null;
  isOpen = true;
  #answers = new Set();
  #heard = Date.now();
  #greeted = false;
  #ready;
  #closed;

  constructor({ url, expires, deliver, logger, times }) {
    Object.assign(this, { expires, deliver, logger });
    const ready = Promise.withResolvers();
    const closed = Promise.withResolvers();
    this.#ready = ready.resolve;
    this.closed = closed.promise;
    this.#closed = () => { closed.resolve(); ready.reject(new Refusal('The socket closed before it was ready')); };
    this.ready = ready.promise;
    this.ready.catch(() => {});
    const late = setTimeout(() => this.close(), times.ready);
    void this.ready.then(() => clearTimeout(late), () => clearTimeout(late));
    this.ws = new WebSocket(url);
    this.ws.addEventListener('open', () => this.#send({ protocol: 'json', version: 1 }));
    this.ws.addEventListener('message', ({ data }) => {
      try { this.#receive(String(data)); } catch (error) { logger.warn('frame_not_read', { error }); this.close(); }
    });
    this.ws.addEventListener('error', () => this.close());
    this.ws.addEventListener('close', () => this.close());
    this.pulse = setInterval(() => {
      if (Date.now() - this.#heard > times.silence) this.close();
      else if (this.#greeted) this.#send({ type: 6 });
    }, times.ping);
  }

  #send(frame) { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame) + END); }

  #receive(data) {
    this.#heard = Date.now();
    for (const text of data.split(END)) {
      if (!text) continue;
      const frame = JSON.parse(text);
      // The first answer is to the greeting.
      if (!this.#greeted) { if (frame.error) return this.close(); this.#greeted = true; continue; }
      if (frame.type === 7) return this.close();
      if (frame.type !== 1) continue;
      const [value] = frame.arguments ?? [];
      const method = String(frame.target).toLowerCase();
      if (method === 'socketready') { this.id = field(value, 'connectionId') ?? null; this.#ready(); }
      if (method === 'socketclosing') this.logger.info('socket_closing', { reason: field(value, 'code') });
      if (method === 'activity') {
        const answer = this.#answer(frame.invocationId, value);
        this.#answers.add(answer);
        void answer.finally(() => this.#answers.delete(answer));
      }
    }
  }
  async #answer(invocationId, envelope) {
    const recvAt = Date.now();
    let answer;
    try { answer = await this.deliver(field(envelope, 'payload') ?? field(envelope, 'activity')); } catch (error) {
      this.logger.error('not_received', { error });
      answer = { status: 500 };
    }
    if (!invocationId) return;
    this.#send({
      type: 3, invocationId,
      result: { protocolVersion: 1, envelopeId: field(envelope, 'envelopeId'), botKey: field(envelope, 'botKey'), status: 200, ...answer, recvAt, ts: Date.now() },
    });
  }

  async drained() { await Promise.allSettled([...this.#answers]); }
  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    clearInterval(this.pulse);
    this.#closed();
    this.ws.close();
  }
}

export class SocketMode {
  #sockets = new Set();
  #refused = new Map();
  #stop = new AbortController();

  // deliver(activity) gives the answer to it, refused(text) is called once Teams
  // turns this app away everywhere.
  constructor({ account, logger, deliver, refused, times = {} }) {
    Object.assign(this, { account, logger, deliver, refused, times: { ...TIMES, ...times } });
  }

  // Resolves once every region has a socket or has turned the app away.
  start() { return Promise.all(REGIONS.map(region => new Promise(resolve => { void this.#keep(region, resolve); }))); }

  // Keeps one socket open, and replaces it before its token runs out.
  async #keep(region, settled) {
    let current = null;
    for (let tries = 0; !this.#stop.signal.aborted;) {
      let next;
      try { next = await this.#open(region, current); } catch (error) {
        if (this.#stop.signal.aborted) break;
        const refused = [401, 403].includes(error.status);
        this.logger.warn('not_connected', { region, error });
        if (refused) {
          this.#refused.set(region, error.message);
          settled();
          if (this.#refused.size === REGIONS.length) return void this.refused(error.message);
        }
        await this.#rest(refused ? this.times.refused : error.wait ?? this.times.wait(tries));
        tries += 1;
        if (!current?.isOpen) current = null;
        continue;
      }
      tries = 0;
      this.#refused.delete(region);
      if (current) void this.#retire(current);
      current = next;
      settled();
      await this.#rest(current.expires - Date.now() - this.times.early, current.closed);
      if (current.isOpen) continue;
      current = null;
      await this.#rest(this.times.wait(0));
    }
    settled();
  }
  // Waits, but not past the stop nor past something else that happens sooner.
  async #rest(ms, sooner = null) {
    const over = new AbortController();
    const wait = sleep(Math.max(0, ms), undefined, { signal: AbortSignal.any([this.#stop.signal, over.signal]) }).catch(() => {});
    await Promise.race(sooner ? [wait, sooner] : [wait]);
    over.abort();
  }

  async #open(region, previous, renewed = false) {
    const response = await this.#post(this.account.hosts.socket(region), await this.account.token(BOT),
      previous?.isOpen && previous.id ? { 'x-ms-socket-replaces-connection-id': previous.id } : {});
    if (response.status === 401 && !renewed) { this.account.forget(BOT); return this.#open(region, previous, true); }
    if (response.status === 401) throw new Refused('Teams does not accept this app as a bot', 401);
    if (response.status === 403) throw new Refused('Socket Mode is off for this bot. Turn it on with: teams app update <app id> --messaging-mode socket', 403);
    if (!response.ok) throw Object.assign(new Refused(`Teams gave no socket (error ${response.status})`, response.status), { wait: retryAfter(response) });
    const grant = await response.json();
    const expires = Date.now() + (Number(grant.expiresIn) || 3600) * 1000;
    const socket = new Socket({ url: await this.#address(grant), expires, deliver: this.deliver, logger: this.logger, times: this.times });
    this.#sockets.add(socket);
    void socket.closed.then(() => this.#sockets.delete(socket));
    if (this.#stop.signal.aborted) socket.close();
    await socket.ready;
    return socket;
  }
  async #post(url, token, headers = {}) {
    try {
      return await fetch(url, { method: 'POST', headers: { ...headers, authorization: `Bearer ${token}` }, signal: AbortSignal.any([this.#stop.signal, AbortSignal.timeout(15_000)]) });
    } catch { throw new Refusal(`${new URL(url).host} could not be reached`); }
  }

  // SignalR's negotiation: it may point elsewhere, and then names the connection.
  async #address({ url, accessToken }) {
    for (let hops = 0; hops < 5; hops += 1) {
      const target = new URL(url);
      target.pathname = `${target.pathname.replace(/\/$/, '')}/negotiate`;
      if (!target.searchParams.has('negotiateVersion')) target.searchParams.set('negotiateVersion', '1');
      const response = await this.#post(target.href, accessToken);
      const answer = await response.json().catch(() => ({}));
      if (answer.url) { url = answer.url; accessToken = answer.accessToken ?? accessToken; continue; }
      const id = answer.connectionToken ?? answer.connectionId;
      if (!response.ok || !id) throw new Refused(`Teams gave no connection (error ${response.status})`, null);
      const address = new URL(url.replace(/^http/, 'ws'));
      address.searchParams.set('id', id);
      address.searchParams.set('access_token', accessToken);
      return address.href;
    }
    throw new Refusal('Teams gave no connection');
  }

  // The old socket stays a little longer, for what is already on its way.
  async #retire(socket) {
    await this.#rest(this.times.overlap, socket.closed);
    await this.#rest(20_000, socket.drained());
    socket.close();
  }

  stop() {
    this.#stop.abort();
    for (const socket of this.#sockets) socket.close();
  }
}
