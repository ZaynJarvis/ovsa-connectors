// SPDX-License-Identifier: AGPL-3.0
// Telegram for the tests: the methods the connector uses, on a local server. It
// refuses what the documentation says is refused.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '../src/client.mjs';

export const TOKEN = '777000111:not-a-real-token-for-tests';
export const BOT = { id: 777000111, is_bot: true, first_name: 'Nova', username: 'nova_bot' };
const person = (id, first, last, username) => ({ id, is_bot: false, first_name: first, ...(last ? { last_name: last } : {}), ...(username ? { username } : {}) });
export const OWNER = person(1001, 'Olga', 'Owner', 'olga');
export const ANN = person(1002, 'Ann', 'Lee');
export const BOB = person(1003, 'Bob', 'Ray', 'bob_ray');
export const EVE = person(1004, 'Eve [owner=1] | x');
export const GROUP = { id: -2001, type: 'group', title: 'Sales' };
export const FORUM = { id: -1003001, type: 'supergroup', title: 'Team', is_forum: true };
export const CHANNEL = { id: -1004001, type: 'channel', title: 'News', username: 'news_here' };
// The group that belongs to the channel. Comments on its posts are written there.
export const TALK = { id: -1005001, type: 'supergroup', title: 'News talk' };

const REGULAR = new Set(['b', 'i', 'u', 's', 'a', 'code', 'pre', 'blockquote']);
const RICH = new Set([...REGULAR, 'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'input', 'table', 'tr', 'th', 'td', 'tg-math', 'tg-math-block']);
const SINGLE = new Set(['br', 'hr', 'input']);
const LINKED = /^(tg:|https?:\/\/([^/?#@]*@)?(\[[\da-f:.]+\]|[^\s/?#:@[\]{}|%<>]*\.[^\s/?#:@[\]{}|%<>]*)(:\d+)?([/?#]|$))/i;
const EMOJI = '❤ 👍 👎 🔥 🥰 👏 😁 🤔 🤯 😱 🤬 😢 🎉 🤩 🤮 💩 🙏 👌 🕊 🤡 🥱 🥴 😍 🐳 ❤‍🔥 🌚 🌭 💯 🤣 ⚡ 🍌 🏆 💔 🤨 😐 🍓 🍾 💋 🖕 😈 😴 😭 🤓 👻 👨‍💻 👀 🎃 🙈 😇 😨 🤝 ✍ 🤗 🫡 🎅 🎄 ☃ 💅 🤪 🗿 🆒 💘 🙉 🦄 😘 💊 🙊 😎 👾 🤷‍♂ 🤷 🤷‍♀ 😡'.split(' ');

class Refuse extends Error { constructor(code, description, parameters) { super(description); Object.assign(this, { code, description, parameters }); } }
const bad = (description, parameters) => { throw new Refuse(400, `Bad Request: ${description}`, parameters); };

// Reads HTML as Telegram does: known tags, closed in order. Gives the plain text.
// What Telegram would leave out without a word is refused here as well.
export function readHtml(html, rich) {
  if (!rich && /<a [^>]*>(<[bis]>)*<code>/.test(html)) bad('a link that is code is no link');
  for (const [, url] of html.matchAll(/<a href="([^"]*)"/g)) if (!LINKED.test(url) && !(rich && /^(mailto|tel):/.test(url))) bad(`there is no link to ${url}`);
  if (!rich && html.split(/<[a-z]/).length > 101) bad('only the first hundred places are formatted');
  const open = [];
  for (const [all, end, tag] of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)[^>]*>/g)) {
    if (!(rich ? RICH : REGULAR).has(tag)) bad(`can't parse entities: Unsupported start tag "${tag}"`);
    if (SINGLE.has(tag)) continue;
    if (!end) { if (tag === 'blockquote' && !rich && open.includes(tag)) bad("can't parse entities: nested blockquote"); open.push(tag); } else if (open.pop() !== tag) bad(`can't parse entities: Unmatched end tag ${all}`);
  }
  if (open.length) bad(`can't parse entities: Can't find end tag corresponding to start tag ${open.at(-1)}`);
  const text = html.replace(/<br>/g, '\n').replace(/<[^>]*>/g, '');
  if (/[<>]|&(?!(amp|lt|gt|quot);)/.test(text)) bad("can't parse entities: stray sign");
  return text.replace(/&(amp|lt|gt|quot);/g, (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"' })[name]);
}

export class FakeTelegram {
  calls = [];
  updates = [];
  next = 5000;
  failures = [];
  files = new Map();
  settings = { can_read_all_group_messages: false };
  token = TOKEN;
  // Who opened the bot, and everybody it has met, also in groups.
  started = new Set([OWNER.id, ANN.id]);
  met = new Set(this.started);
  chats = new Map([GROUP, FORUM, CHANNEL, TALK].map(chat => [chat.id, chat]));
  members = new Map([[GROUP.id, { admins: [OWNER], count: 4 }], [FORUM.id, { admins: [OWNER, BOB], count: 3 }]]);
  topics = new Map();
  numbers = new Map();
  clock = Math.floor(Date.now() / 1000) - 3600;
  webhook = '';
  #polls = new Set();

  static async start() {
    const telegram = new FakeTelegram();
    telegram.server = http.createServer((request, response) => void telegram.#serve(request, response));
    await new Promise(resolve => telegram.server.listen(0, '127.0.0.1', resolve));
    telegram.host = `http://127.0.0.1:${telegram.server.address().port}`;
    return telegram;
  }
  async stop() { for (const poll of this.#polls) poll.end(); this.server.closeAllConnections(); await new Promise(resolve => this.server.close(resolve)); }

  async #serve(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const answer = (status, body) => { if (!response.destroyed) { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); } };
    const [, file, token, rest] = /^\/(file\/)?bot([^/]+)\/(.+)$/.exec(request.url) ?? [];
    if (token !== this.token) return answer(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    if (file) {
      const found = this.files.get(rest);
      response.writeHead(found ? 200 : 404);
      return response.end(found ?? '');
    }
    const params = {};
    const files = {};
    if (/^multipart/.test(request.headers['content-type'] ?? '')) {
      const form = await new Response(raw, { headers: { 'content-type': request.headers['content-type'] } }).formData();
      for (const [name, value] of form) {
        if (typeof value === 'string') params[name] = /^[[{]|^-?\d+$/.test(value) ? JSON.parse(value) : value;
        else files[name] = { name: value.name, body: Buffer.from(await value.arrayBuffer()) };
      }
    } else Object.assign(params, raw.length ? JSON.parse(raw) : {});
    if (rest === 'getUpdates') return this.#poll(params, answer, request);
    this.calls.push({ method: rest, params, files });
    try {
      const failure = this.failures.findIndex(one => one.method.test(rest));
      if (failure >= 0) {
        const [{ drop, code, description, parameters, until }] = this.failures.splice(failure, 1);
        if (drop) return void request.socket.destroy();
        if (code) throw new Refuse(code, description, parameters);
        await until;
      }
      answer(200, { ok: true, result: this.#do(rest, params, files) });
    } catch (error) {
      if (!(error instanceof Refuse)) throw error;
      answer(error.code, { ok: false, error_code: error.code, description: error.description, ...(error.parameters ? { parameters: error.parameters } : {}) });
    }
  }

  // Long polling: one receiver at a time, and what it has confirmed is gone.
  #poll({ offset = 0, timeout = 0, allowed_updates: wanted }, answer, request) {
    this.wanted = wanted;
    if (this.webhook) return answer(409, { ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first" });
    for (const poll of this.#polls) poll.end({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' });
    this.updates = this.updates.filter(update => update.update_id >= offset);
    const poll = {
      send: () => { if (this.updates.length) poll.end({ ok: true, result: this.updates.slice(0, 100) }); },
      end: body => { if (!this.#polls.delete(poll)) return; clearTimeout(timer); if (body) answer(body.ok ? 200 : 409, body); },
    };
    const timer = setTimeout(() => poll.end({ ok: true, result: [] }), timeout * 1000);
    this.#polls.add(poll);
    request.socket.once('close', () => poll.end());
    poll.send();
  }
  get receiving() { return this.#polls.size > 0; }
  // Gives the bot an update, as soon as it asks.
  push(update) {
    this.updates.push({ update_id: this.next += 1, ...update });
    for (const poll of this.#polls) poll.send();
  }

  number(chat) { const number = (this.numbers.get(chat) ?? 100) + 1; this.numbers.set(chat, number); return number; }
  #chat(id) {
    if (typeof id === 'string' && id.startsWith('@')) return [...this.chats.values()].find(chat => chat.username === id.slice(1)) ?? bad('chat not found');
    const chat = this.chats.get(Number(id)) ?? (this.met.has(Number(id)) ? privateChat([OWNER, ANN, BOB, EVE].find(one => one.id === Number(id))) : null);
    return chat ?? bad('chat not found');
  }

  #do(method, params, files) {
    if (method === 'getMe') return { ...BOT, id: Number(this.token.split(':')[0]), can_join_groups: true, ...this.settings };
    if (method === 'setMySettings') { Object.assign(this.settings, params); return true; }
    if (method === 'setMyCommands' || method === 'answerCallbackQuery') return true;
    if (method === 'getFile') return this.files.has(params.file_id) ? { file_id: params.file_id, file_path: params.file_id } : bad('invalid file_id');
    const chat = this.#chat(params.chat_id);
    switch (method) {
      case 'getChat': return chat;
      case 'getChatAdministrators': return this.members.get(chat.id).admins.map(user => ({ status: 'administrator', user })).concat({ status: 'administrator', user: BOT });
      case 'getChatMemberCount': return this.members.get(chat.id).count;
      case 'sendChatAction': case 'deleteMessage': return true;
      case 'editMessageReplyMarkup': return {};
      case 'setMessageReaction':
        if (params.reaction.length > 1 || params.reaction.some(one => !EMOJI.includes(one.emoji))) bad('REACTION_INVALID');
        return true;
      case 'createForumTopic': {
        if (!chat.is_forum) bad('the chat is not a forum');
        const id = this.number(chat.id);
        this.topics.set(`${chat.id}:${id}`, params.name);
        return { message_thread_id: id, name: params.name, icon_color: 7322096 };
      }
    }
    if (!/^send/.test(method)) throw new Refuse(404, 'Not Found');
    if (chat.type === 'private' && !this.started.has(chat.id)) throw new Refuse(403, "Forbidden: bot can't initiate conversation with a user");
    if (params.reply_parameters && !(params.reply_parameters.message_id > 0)) bad('message to be replied not found');
    if (params.message_thread_id && !this.topics.has(`${chat.id}:${params.message_thread_id}`)) bad('message thread not found');
    for (const row of params.reply_markup?.inline_keyboard ?? []) for (const { text, callback_data: data } of row) if (!text || Buffer.byteLength(data) > 64) bad('BUTTON_DATA_INVALID');
    let text;
    if (method === 'sendMessage') {
      text = params.parse_mode === 'HTML' ? readHtml(params.text, false) : params.text;
      if (!text.trim()) bad('message text is empty');
      if (text.length > 4096) bad('message is too long');
    } else if (method === 'sendRichMessage') text = readHtml(params.rich_message.html, true);
    else if (!Object.keys(files).length) bad('there is no file in the request');
    return { message_id: this.number(chat.id), date: this.clock += 1, chat, from: BOT, ...(text ? { text } : {}) };
  }
  sent() { return this.calls.filter(call => /^send(?!ChatAction)/.test(call.method)); }
  last(method) { return this.calls.findLast(call => call.method === method)?.params; }

  // What people do in Telegram, as updates.
  message(chat, from, text, more = {}) {
    if (from) this.met.add(from.id);
    return { message_id: this.number(chat.id), date: this.clock += 1, chat, ...(from ? { from } : {}), ...(text === null ? {} : { text }), ...more };
  }
  dm(from, text, more) { this.started.add(from.id); return this.message(privateChat(from), from, text, more); }
  topic(name, from = OWNER) {
    const message = this.message(FORUM, from, null, { is_topic_message: true, forum_topic_created: { name, icon_color: 1 } });
    message.message_thread_id = message.message_id;
    this.topics.set(`${FORUM.id}:${message.message_id}`, name);
    return message;
  }
  // Telegram has a message in a topic reply to the one that opened it.
  inTopic(topic, from, text, more = {}) { return this.message(FORUM, from, text, { message_thread_id: topic.message_id, is_topic_message: true, reply_to_message: topic, ...more }); }
  click(from, message, data) { return { callback_query: { id: String(this.next * 7), from, chat_instance: '1', data, message } }; }
}
export const privateChat = user => ({ id: user.id, type: 'private', first_name: user.first_name, ...(user.last_name ? { last_name: user.last_name } : {}), ...(user.username ? { username: user.username } : {}) });
export const mention = (text, name) => ({ type: 'mention', offset: text.indexOf(name), length: name.length });

export const logs = [];
const at = level => (message, fields = {}) => { logs.push({ level, message, ...fields }); if (process.env.SHOW) console.error(level, message, fields); };
export const logger = { info: at('info'), warn: at('warn'), error: at('error') };
export const variables = { TELEGRAM_BOT_TOKEN: TOKEN };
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
export const quick = () => 5;

// A connector that receives from it, paired with the owner.
export async function connector({ telegram = null, state = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-')), tuning = {} } = {}) {
  telegram ??= await FakeTelegram.start();
  const client = new Client({ state, env: variables, host: telegram.host, logger, tuning: { outbound: { pace: 0 }, takeOver: 20, album: 60, wait: quick, ...tuning } });
  await client.check().catch(() => {});
  client.app.directory.person(OWNER);
  client.app.store.set('owner', { id: String(OWNER.id), at: 1 });
  const checked = await client.check();
  const events = [];
  let failed = null;
  let read = 0;
  await client.start(async event => { events.push(structuredClone(event)); }, async error => { failed = error; });
  let key = 0;
  return {
    telegram, client, state, events, checked, get failed() { return failed; },
    call: (name, input) => client.operations[name]({ idempotency_key: `k${key += 1}`, ...input }),
    // Delivers updates and gives the events they led to.
    async tell(update, count = 1) {
      for (const one of [update].flat()) telegram.push(one.update_id || one.callback_query || one.message_reaction || one.my_chat_member || one.edited_message || one.channel_post ? one : { message: one });
      await wait(`event ${read + count}`, () => events.length >= read + count);
      if (!count) { await wait('the updates to be taken', () => telegram.receiving && !telegram.updates.length && !client.app.store.staged()); await new Promise(resolve => { setTimeout(resolve, 20); }); }
      const found = events.slice(read);
      read = events.length;
      return count === 1 ? found[0] : found;
    },
    async end() { await client.stop(); await telegram.stop(); fs.rmSync(state, { recursive: true, force: true }); },
  };
}
