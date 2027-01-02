// SPDX-License-Identifier: AGPL-3.0
// What an instance keeps and how it hears from Telegram, shared by the connector
// and the sign-in.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { Api, backoff } from './api.mjs';
import { Refusal } from './bridge.mjs';
import { Directory } from './directory.mjs';
import { HOST } from './hosts.mjs';
import { Store } from './store.mjs';

const WANTED = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'message_reaction', 'callback_query', 'my_chat_member'];
// Commands that Core takes from its owner. Telegram lists them next to the input.
const COMMANDS = { status: '查看工作状态与耗时', new: '清除上下文，开启新会话', tasks: '查看或停止后台任务', model: '查看或切换模型', help: '查看全部命令' };

export function openApp({ state, env, host = HOST, wait }) {
  const token = env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
  if (!/^\d{1,20}:[\w-]{20,200}$/.test(token)) throw new Refusal('TELEGRAM_BOT_TOKEN needs the token @BotFather gave out, such as 123456:ABC…');
  if (!state) throw new Refusal('The state directory is missing');
  const media = path.join(path.resolve(state), 'media');
  fs.mkdirSync(media, { recursive: true, mode: 0o700 });
  // Another bot has chats and an owner of its own.
  const own = path.join(path.resolve(state), `bot-${token.split(':')[0]}`);
  const store = new Store(`${own}.db`);
  const api = new Api({ token, host, ...(wait ? { wait } : {}) });
  return { store, api, media, lock: () => lock(`${own}.lock`), directory: new Directory({ store, api }) };
}

// Asks Telegram who this bot is. Also shows whether the token is right.
export async function identify({ api, store }) {
  let me;
  try { me = await api.call('getMe'); } catch (error) {
    if ([401, 404].includes(error.code)) throw new Refusal('Telegram does not know this token. Copy it from @BotFather again');
    throw error;
  }
  store.set('self', { id: String(me.id), name: me.first_name, username: me.username });
  return me;
}

// Telegram hands each update to one receiver only, so only one process may ask.
// The system frees this lock when that process ends.
function lock(file) {
  const db = new DatabaseSync(file);
  try { db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE'); } catch { db.close(); return null; }
  return () => { if (db.isOpen) db.close(); };
}

// Keeps what comes in first and lets it be looked at later. Whoever starts the
// bot with the code shown at sign-in is the owner.
export class Intake {
  constructor({ app, logger, staged = () => {}, paired = () => {}, wait = backoff }) { Object.assign(this, { ...app, logger, staged, paired, wait }); }

  // Asks for updates until it is told to stop. Ends with an error when going on is no use.
  async run(signal) {
    for (let failures = 0; !signal.aborted;) {
      try {
        const updates = await this.api.call('getUpdates', { offset: this.store.setting('offset') ?? 0, timeout: 50, allowed_updates: WANTED }, { signal, timeout: 65_000, patience: 0 });
        failures = 0;
        if (!updates.length) continue;
        this.store.take(updates.filter(update => !this.#claims(update.message)), updates.at(-1).update_id + 1);
        this.staged();
      } catch (error) {
        if (signal.aborted) return;
        if ([401, 404].includes(error.code)) throw new Refusal('Telegram no longer accepts the token of this bot');
        if (error.code === 409 && /webhook/.test(error.description)) throw new Refusal('This bot has a webhook, so another program receives its messages. Use another bot, or remove the webhook');
        // A process that has just ended may still have a request open.
        if (error.code === 409 && failures >= 5) throw new Refusal('Another program receives the messages of this bot. Stop it, or use another bot. The built-in telegram connector must be off');
        this.logger.warn('not_received', { error });
        await sleep(this.wait(failures), undefined, { signal }).catch(() => {});
        failures += 1;
      }
    }
  }

  #claims(message) {
    const claim = message?.chat?.type === 'private' ? this.store.setting('claim') : null;
    if (!claim || claim.until < Date.now() || message.text !== `/start ${claim.code}`) return false;
    const { id } = this.directory.chat(message.chat);
    this.store.set('owner', { id, at: Date.now() });
    this.store.set('claim', null);
    void this.#greet(id);
    return true;
  }
  // Shows both sides that it works: what the owner sends arrives, and so does the answer.
  async #greet(id) {
    const problem = await this.api.call('sendMessage', { chat_id: id, text: '已配对，之后在这里直接说就行' }).then(() => null, error => error);
    if (problem) this.logger.warn('not_greeted', { error: problem });
    await this.api.call('setMyCommands', { scope: { type: 'chat', chat_id: id }, commands: Object.entries(COMMANDS).map(([command, description]) => ({ command, description })) })
      .catch(error => this.logger.warn('no_command_menu', { error }));
    this.paired({ name: this.directory.name(id), problem });
  }
}
