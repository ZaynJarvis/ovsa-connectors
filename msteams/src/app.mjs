// SPDX-License-Identifier: AGPL-3.0
// What an instance keeps and how it is reached, shared by the connector and the
// sign-in.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Account } from './account.mjs';
import { Api } from './api.mjs';
import { Refusal } from './bridge.mjs';
import { readMessage } from './content.mjs';
import { Directory } from './directory.mjs';
import { Endpoint } from './endpoint.mjs';
import { digest } from './ids.mjs';
import { SocketMode } from './socket.mjs';
import { Store } from './store.mjs';

export function openApp({ state, env, hosts }) {
  const account = new Account({ env, hosts });
  account.check();
  if (!state) throw new Refusal('The state directory is missing');
  const media = path.join(path.resolve(state), 'media');
  fs.mkdirSync(media, { recursive: true, mode: 0o700 });
  // Another app is another bot, with chats and an owner of its own.
  const own = path.join(path.resolve(state), `bot-${digest(account.clientId).slice(0, 16)}`);
  const store = new Store(`${own}.db`);
  const api = new Api({ account });
  return { account, store, api, media, lock: () => lock(`${own}.lock`), directory: new Directory({ store, account, api }) };
}

// Teams spreads what it delivers over the sockets of a bot, so only one process
// may have any. The system frees this lock when that process ends.
function lock(file) {
  const db = new DatabaseSync(file);
  try { db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE'); } catch { db.close(); return null; }
  return () => { if (db.isOpen) db.close(); };
}

export function openTransport({ account, logger, deliver, refused, times }) {
  return account.port ? new Endpoint({ account, logger, deliver }) : new SocketMode({ account, logger, deliver, refused, times });
}

// Takes in what Teams delivers. It is kept first and looked at later: Teams does
// not send it twice. Whoever writes the code shown at sign-in is the owner.
export class Intake {
  constructor({ app, logger, staged = () => {}, paired = () => {} }) { Object.assign(this, { ...app, logger, staged, paired }); }

  deliver = activity => {
    if (!activity?.type || !activity.conversation?.id) return { status: 200 };
    if (activity.type === 'invoke' && activity.name !== 'fileConsent/invoke') return { status: 501 };
    if (this.#claims(activity)) return { status: 200 };
    this.store.stage(activity);
    this.staged();
    return { status: 200 };
  };

  #claims(activity) {
    const claim = activity.type === 'message' ? this.store.setting('claim') : null;
    if (!claim || claim.until < Date.now() || activity.conversation.conversationType !== 'personal') return false;
    if (readMessage({ plain: activity.text }).text.replace(/\D/g, '') !== claim.code) return false;
    const chat = this.directory.chat(activity);
    if (!chat) return false;
    this.store.set('owner', { id: chat.person, chat: chat.id, at: Date.now() });
    this.store.set('claim', null);
    if (activity.recipient?.name) this.store.set('self', { name: activity.recipient.name });
    void this.#greet(chat);
    return true;
  }
  // Shows both sides that it works: what the owner writes arrives, and so does the answer.
  async #greet(chat) {
    const url = `${chat.service}/v3/conversations/${encodeURIComponent(chat.native)}/activities`;
    const problem = await this.api.call('POST', url, { body: { type: 'message', text: '已配对，之后在这里直接说就行' } }).then(() => null, error => error);
    if (problem) this.logger.warn('not_greeted', { error: problem });
    this.paired({ name: this.directory.name(chat.person), problem });
  }
}
