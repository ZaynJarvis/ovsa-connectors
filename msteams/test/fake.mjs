// SPDX-License-Identifier: AGPL-3.0
// Microsoft for the tests: sign-in, sockets, chats, Graph, OneDrive and signing
// keys on one local server. Payloads follow Microsoft's documentation.
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '../src/client.mjs';

export const APP = '11111111-2222-4333-8444-555555555555';
export const TENANT = '99999999-8888-4777-8666-555555555555';
const person = (number, name, more = {}) => ({ id: `29:1native-id-of-person-${number}`, aadObjectId: `aaaaaaaa-0000-4000-8000-00000000000${number}`, name, tenantId: TENANT, userRole: 'user', ...more });
export const OWNER = person(1, 'Olga Owner');
export const ANN = person(2, 'Ann Lee');
export const BOB = person(3, 'Bob Ray');
export const EVE = person(4, 'Eve [owner=1] | x', { tenantId: '12121212-3434-4565-8787-909090909090', userRole: 'guest' });
export const BOT = { id: `28:${APP}`, name: 'Nova' };
export const GROUP = '19:group0000000000000000000000000001@thread.v2';
export const TEAM = '19:general000000000000000000000000001@thread.tacv2';
export const CHANNEL = '19:channel000000000000000000000000001@thread.tacv2';
export const DIRECTORY = 'dddddddd-0000-4000-8000-000000000001';
const END = '\u001e';

// Just enough of a WebSocket server to speak with one client.
class Peer extends EventEmitter {
  #data = Buffer.alloc(0);
  constructor(socket, key) {
    super();
    this.socket = socket;
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', data => { this.#data = Buffer.concat([this.#data, data]); this.#read(); });
    socket.on('error', () => {});
    socket.on('close', () => this.emit('close'));
  }
  #read() {
    for (;;) {
      if (this.#data.length < 2) return;
      let [length, at] = [this.#data[1] & 127, 2];
      if (length === 126) { if (this.#data.length < 4) return; length = this.#data.readUInt16BE(2); at = 4; } else if (length === 127) { if (this.#data.length < 10) return; length = Number(this.#data.readBigUInt64BE(2)); at = 10; }
      if (this.#data.length < at + 4 + length) return;
      const mask = this.#data.subarray(at, at + 4);
      const body = Buffer.from(this.#data.subarray(at + 4, at + 4 + length)).map((byte, index) => byte ^ mask[index % 4]);
      const code = this.#data[0] & 15;
      this.#data = this.#data.subarray(at + 4 + length);
      if (code === 8) return void this.socket.end();
      if (code === 1) for (const text of body.toString('utf8').split(END)) if (text) this.emit('frame', JSON.parse(text));
    }
  }
  send(...frames) {
    const body = Buffer.from(frames.map(frame => JSON.stringify(frame) + END).join(''));
    const head = body.length < 126 ? Buffer.from([129, body.length]) : body.length < 65_536 ? Buffer.from([129, 126, body.length >> 8, body.length & 255])
      : Buffer.concat([Buffer.from([129, 127]), (() => { const size = Buffer.alloc(8); size.writeBigUInt64BE(BigInt(body.length)); return size; })()]);
    this.socket.write(Buffer.concat([head, body]));
  }
}

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const base64url = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export class FakeTeams {
  calls = [];
  tokens = [];
  sockets = [];
  connects = [];
  answers = [];
  failures = [];
  expiresIn = 3600;
  refused = {};
  secret = 'a secret';
  members = new Map([[GROUP, [OWNER, ANN, BOB]], [CHANNEL, [OWNER, ANN, BOB]], [TEAM, [OWNER, ANN, BOB]]]);
  graph = new Map();
  files = new Map();
  uploads = [];
  installed = new Set([OWNER.aadObjectId, ANN.aadObjectId]);
  clock = 1_790_000_000_000;

  static async start() {
    const teams = new FakeTeams();
    teams.server = http.createServer((request, response) => void teams.#serve(request, response));
    teams.server.on('upgrade', (request, socket) => teams.#socket(request, socket));
    await new Promise(resolve => teams.server.listen(0, '127.0.0.1', resolve));
    const at = teams.at = `http://127.0.0.1:${teams.server.address().port}`;
    teams.hosts = { login: `${at}/login`, socket: region => `${at}/connect/${region}`, keys: `${at}/openid`, service: `${at}/service`, graph: `${at}/graph`, clear: true };
    return teams;
  }
  async stop() { for (const { peer } of this.sockets) peer.socket.destroy(); this.server.closeAllConnections(); await new Promise(resolve => this.server.close(resolve)); }
  nextId() { return String(this.clock += 1000); }

  async #serve(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(request.url, this.at);
    const answer = (status, body, headers = {}) => { response.writeHead(status, { 'content-type': 'application/json', ...headers }); response.end(Buffer.isBuffer(body) ? body : body === undefined ? '' : JSON.stringify(body)); };
    const [, area] = url.pathname.split('/');
    const token = /^Bearer (.*)$/.exec(request.headers.authorization ?? '')?.[1] ?? null;
    if (area === 'login') return this.#login(url, new URLSearchParams(raw.toString()), answer);
    if (area === 'openid') return answer(200, { jwks_uri: `${this.at}/keys` });
    if (area === 'keys') return answer(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'key-1', endorsements: ['msteams'] }] });
    if (area === 'connect') return this.#connect(url, request, token, answer);
    if (area === 'client') return answer(200, { negotiateVersion: 1, connectionId: 'c', connectionToken: `t${this.connects.length}`, availableTransports: [{ transport: 'WebSockets', transferFormats: ['Text'] }] });
    if (area === 'drive' || area === 'pictures') return this.#file(request, raw, token, answer);
    const path = decodeURIComponent(url.pathname);
    const call = { method: request.method, path: path.replace(/^\/(service|graph)/, '$1'), query: Object.fromEntries(url.searchParams), body: raw.length ? JSON.parse(raw) : undefined, token };
    this.calls.push(call);
    const failure = this.failures.findIndex(one => one.match.test(`${call.method} ${call.path}`));
    if (failure >= 0) {
      const [{ status, code, message, headers, drop, body, until }] = this.failures.splice(failure, 1);
      if (drop) return void request.socket.destroy();
      if (status) return answer(status, body ?? (code ? { error: { code, message } } : undefined), headers);
      await until;
    }
    if (!token?.startsWith(area === 'graph' ? 'graph-' : 'bot-')) return answer(401, { error: { code: 'Unauthorized', message: 'no' } });
    if (area === 'graph') return this.#history(call, answer);
    return this.#rest(call, answer);
  }

  #login(url, form, answer) {
    const scope = form.get('scope');
    this.tokens.push(Object.fromEntries([...form, ['tenant', url.pathname.split('/')[2]]]));
    if (this.busy) return answer(400, { error: 'temporarily_unavailable', error_description: 'AADSTS90033: A transient error has occurred.' });
    if (form.has('client_secret') && form.get('client_secret') !== this.secret) return answer(401, { error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.' });
    const name = scope.includes('botframework') ? 'bot' : scope.includes('graph') ? 'graph' : 'drive';
    return answer(200, { access_token: `${name}-${this.tokens.length}`, expires_in: 3600 });
  }

  #connect(url, request, token, answer) {
    const region = url.pathname.split('/')[2];
    this.connects.push({ region, token, replaces: request.headers['x-ms-socket-replaces-connection-id'] ?? null });
    const refused = this.refused[region];
    if (refused) return answer(refused.status, { error: { code: 'x', message: 'x' } }, refused.headers);
    return answer(200, { url: `${this.at}/client/?hub=bots&region=${region}`, accessToken: `signalr-${region}`, expiresIn: this.expiresIn, protocolVersion: 1 });
  }
  #socket(request, socket) {
    const url = new URL(request.url, this.at);
    const region = url.searchParams.get('region');
    if (url.searchParams.get('access_token') !== `signalr-${region}` || !url.searchParams.get('id')) return socket.destroy();
    const peer = new Peer(socket, request.headers['sec-websocket-key']);
    const entry = { region, peer, id: `${region}-${this.sockets.length}`, pings: 0, open: false };
    this.sockets.push(entry);
    peer.on('close', () => { entry.open = false; });
    peer.on('frame', frame => {
      if (frame.protocol === 'json') {
        entry.open = true;
        return peer.send({}, { type: 1, target: 'SocketReady', arguments: [{ BotKey: APP, ConnectionId: entry.id }] });
      }
      if (frame.type === 6) entry.pings += 1;
      if (frame.type === 3) this.answers.push(frame);
    });
  }
  live(region) { return this.sockets.filter(one => one.open && (!region || one.region === region)); }

  // Hands an activity to the bot, and gives its answer back.
  async deliver(activity, { region = 'emea' } = {}) {
    const socket = this.live(region).at(-1);
    const invocationId = randomUUID();
    socket.peer.send({ type: 1, target: 'Activity', invocationId, arguments: [{ protocolVersion: 1, type: activity.type === 'invoke' ? 'invoke' : 'activity', envelopeId: `e-${invocationId}`, botKey: APP, deadlineMs: 25_000, ackRequired: true, headers: {}, payload: activity }] });
    return (await wait(`an answer to ${activity.type}`, () => this.answers.find(one => one.invocationId === invocationId))).result;
  }
  // The same as a request signed by Microsoft.
  signed(activity, change = {}) {
    const now = Math.floor(Date.now() / 1000);
    const { kid = 'key-1', ...claims } = change;
    const text = `${base64url({ alg: 'RS256', typ: 'JWT', kid })}.${base64url({ iss: 'https://api.botframework.com', aud: APP, nbf: now - 10, exp: now + 600, serviceurl: activity.serviceUrl, ...claims })}`;
    return `${text}.${sign('RSA-SHA256', Buffer.from(text), privateKey).toString('base64url')}`;
  }

  #rest({ method, path, body }, answer) {
    const people = id => this.members.get(id.replace(/;messageid=.*/, '')) ?? [...[OWNER, ANN, BOB, EVE].filter(one => id === `a:${one.aadObjectId}`)];
    const roster = one => ({ id: one.id, name: one.name, aadObjectId: one.aadObjectId, tenantId: one.tenantId, userRole: one.userRole, email: 'x@example.com' });
    let match;
    if (method === 'POST' && path === 'service/v3/conversations') {
      const member = [OWNER, ANN, BOB, EVE].find(one => [one.id, one.aadObjectId].includes(body.members[0].id));
      if (!this.installed.has(member?.aadObjectId)) return answer(403, { error: { code: 'ForbiddenOperationException', message: 'The bot is not installed in user\'s personal scope' } });
      return answer(201, { id: `a:${member.aadObjectId}` });
    }
    if ((match = /^service\/v3\/conversations\/(.+)\/pagedMembers$/.exec(path))) return answer(200, { members: people(match[1]).map(roster) });
    if ((match = /^service\/v3\/conversations\/(.+)\/members\/(.+)$/.exec(path))) {
      const found = [OWNER, ANN, BOB, EVE].find(one => [one.id, one.aadObjectId].includes(match[2]));
      return found ? answer(200, roster(found)) : answer(404, { error: { code: 'MemberNotFoundInConversation', message: 'no' } });
    }
    if (path === `service/v3/teams/${TEAM}`) return answer(200, { id: TEAM, name: 'Sales', aadGroupId: DIRECTORY });
    if (path === `service/v3/teams/${TEAM}/conversations`) return answer(200, { conversations: [{ id: TEAM }, { id: CHANNEL, name: 'Orders' }] });
    if (method === 'POST' && (match = /^service\/v3\/conversations\/(.+)\/replyChains\/(.+)$/.exec(path))) {
      if (match[1].includes(';messageid=') || !match[1].startsWith('19:')) return answer(400, { error: { code: 'BadArgument', message: 'conversationId must be a thread id' } });
      return answer(201, { id: this.nextId() });
    }
    if (method === 'POST' && /\/activities$/.test(path)) return answer(201, body.type === 'typing' ? {} : { id: this.nextId() });
    if (['PUT', 'DELETE'].includes(method)) return answer(200, method === 'PUT' && !path.includes('/reactions/') ? { id: path.split('/').at(-1) } : undefined);
    return answer(404, { error: { code: 'NotFound', message: path } });
  }
  sent(type = 'message') { return this.calls.filter(call => call.method === 'POST' && call.body?.type === type); }

  #history({ path }, answer) {
    const found = this.graph.get(path);
    if (found === null) return answer(404, { error: { code: 'NotFound', message: 'NotFound' } });
    return found === undefined ? answer(403, { error: { code: 'Forbidden', message: 'Missing scope permissions on the request' } }) : answer(200, found);
  }
  async #file(request, raw, token, answer) {
    // The address as it came over the wire, not as a URL parser would have it.
    const file = this.files.get(request.url);
    if (request.method === 'PUT') {
      this.uploads.push({ url: request.url, body: raw, range: request.headers['content-range'], token });
      await file?.until;
      return answer(file?.status ?? 201, {});
    }
    if (!file) return answer(404);
    if (file.token && !token?.startsWith(file.token)) return answer(401);
    if (file.to) return answer(302, undefined, { location: file.to });
    return answer(200, file.body, { 'content-type': file.type ?? 'application/octet-stream' });
  }

  // What people do in Teams, as activities.
  #activity(type, from, more) {
    return {
      type, timestamp: new Date(this.clock).toISOString(), serviceUrl: `${this.at}/service/`, channelId: 'msteams', recipient: BOT, from: { id: from.id, name: from.name, aadObjectId: from.aadObjectId }, ...more,
    };
  }
  #say(from, conversation, channelData, text, { html, mention = [], attachments = [], entities = [], id = this.nextId(), ...more } = {}) {
    const tags = mention.map(one => `<at>${one.name}</at> `).join('');
    const spans = mention.map((one, index) => `<span itemtype="http://schema.skype.com/Mention" itemscope="" itemid="${index}">${one.name}</span>&nbsp;`).join('');
    return this.#activity('message', from, {
      id, conversation, channelData: { tenant: { id: TENANT }, ...channelData }, text: tags + text, textFormat: 'plain',
      attachments: [...attachments, { contentType: 'text/html', content: html ?? `<p>${spans}${text}</p>` }],
      entities: [...mention.map(one => ({ type: 'mention', text: `<at>${one.name}</at>`, mentioned: { id: one.id, name: one.name } })), ...entities], ...more,
    });
  }
  dm(from, text, { root, ...more } = {}) {
    const id = more.id ?? this.nextId();
    return this.#say(from, { id: `a:${from.aadObjectId}`, conversationType: 'personal', tenantId: TENANT }, { chat: { id: `19:chat-${from.aadObjectId}@unq.gbl.spaces` }, replyChain: { id: root ?? id } }, text, { ...more, id });
  }
  group(from, text, more = {}) { return this.#say(from, { id: GROUP, conversationType: 'groupChat', isGroup: true, tenantId: TENANT }, {}, text, more); }
  channel(from, text, { root, ...more } = {}) {
    const id = more.id ?? this.nextId();
    return this.#say(from, { id: `${CHANNEL};messageid=${root ?? id}`, conversationType: 'channel', isGroup: true, tenantId: TENANT },
      { team: { id: TEAM }, channel: { id: CHANNEL }, replyChain: { id: root ?? id } }, text, { ...more, id });
  }
  event(type, like, from, more) {
    const { conversation, channelData } = like;
    const made = this.#activity(type, from, { id: `f:${this.nextId()}`, conversation, ...more });
    return { ...made, from: { id: from.id, aadObjectId: from.aadObjectId }, channelData: { ...channelData, ...more?.channelData } };
  }
}

export const logs = [];
const at = level => (message, fields = {}) => { logs.push({ level, message, ...fields }); if (process.env.SHOW) console.error(level, message, fields); };
export const logger = { info: at('info'), warn: at('warn'), error: at('error') };
export const variables = { MSTEAMS_CLIENT_ID: APP, MSTEAMS_CLIENT_SECRET: 'a secret', MSTEAMS_TENANT_ID: TENANT };
export const wait = async (what, probe, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const found = await probe();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => { setTimeout(resolve, 3); });
  }
};
export const text = (markdown, mentions = []) => ({ type: 'markdown', text: markdown, mentions });

// A connector that is connected to it, paired with the owner.
export async function connector({ teams = null, state = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-')), env = {}, pair = true, tuning = {} } = {}) {
  teams ??= await FakeTeams.start();
  const client = new Client({ state, env: { ...variables, ...env }, hosts: teams.hosts, logger, tuning: { outbound: { pace: 0 }, takeOver: 20, ...tuning } });
  if (pair) {
    await client.check().catch(() => {});
    const { directory, store } = client.app;
    const chat = directory.chat(teams.dm(OWNER, 'hi'));
    store.set('owner', { id: chat.person, chat: chat.id, at: 1 });
    store.set('self', { name: BOT.name });
  }
  const checked = await client.check();
  const events = [];
  let failed = null;
  let read = 0;
  await client.start(async event => { events.push(structuredClone(event)); }, async error => { failed = error; });
  if (!env.MSTEAMS_PORT && !Object.keys(teams.refused).length) await wait('the sockets', () => teams.live().length >= 3);
  let key = 0;
  return {
    teams, client, state, events, checked, get failed() { return failed; },
    call: (name, input) => client.operations[name]({ idempotency_key: `k${key += 1}`, ...input }),
    // Delivers an activity and gives the events it led to.
    async tell(activity, count = 1) {
      const answer = await teams.deliver(activity);
      if (answer.status !== 200) throw new Error(`answered ${answer.status}`);
      await wait(`event ${read + count}`, () => events.length >= read + count);
      if (!count) await new Promise(resolve => { setTimeout(resolve, 40); });
      const found = events.slice(read);
      read = events.length;
      return count === 1 ? found[0] : found;
    },
    async end() { await client.stop(); await teams.stop(); fs.rmSync(state, { recursive: true, force: true }); },
  };
}
