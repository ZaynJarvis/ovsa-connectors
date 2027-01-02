// SPDX-License-Identifier: AGPL-3.0
// Older messages of groups and channels, from Microsoft Graph. It gives them only
// where the app was allowed to read all messages, and never for private chats.
import { GRAPH } from './account.mjs';
import { readMessage } from './content.mjs';
import { refOf, timeOf } from './ids.mjs';

export class History {
  #refused = new Map();

  constructor({ store, directory, account, api, logger }) { Object.assign(this, { store, directory, account, api, logger }); }

  async #get(chat, path) {
    if ((this.#refused.get(chat.id) ?? 0) > Date.now()) return null;
    try { return await this.api.call('GET', `${this.account.hosts.graph}${path}`, { scope: GRAPH, patience: 10_000 }); } catch (error) {
      // Not allowed stays so for a while. What is stored has to do.
      if ([401, 403].includes(error.status)) this.#refused.set(chat.id, Date.now() + 3_600_000);
      this.logger.info('history_not_read', { error });
      return null;
    }
  }
  // Where Graph has the messages of a chat.
  async path(chat) {
    const at = encodeURIComponent(chat.native);
    if (chat.kind === 'group') return `/chats/${at}/messages`;
    if (chat.kind !== 'channel' || !chat.team) return null;
    const team = this.store.team(chat.team)?.directory ?? (await this.directory.readTeam(chat.team, chat.service).catch(() => null))?.directory;
    return team ? `/teams/${team}/channels/${at}/messages` : null;
  }

  // Keeps the latest messages, in a channel its posts. Tells whether there are more.
  async read(chat, limit) {
    const path = await this.path(chat);
    return path ? this.#keepAll(chat, await this.#get(chat, `${path}?$top=${Math.min(50, limit)}`)) : false;
  }
  async readThread(chat, root) {
    const path = chat.kind === 'channel' && await this.path(chat);
    const native = this.store.message(chat.id, root)?.native ?? root;
    if (!path || !/^\d+$/.test(native)) return false;
    const [first, replies] = await Promise.all([this.#get(chat, `${path}/${native}`), this.#get(chat, `${path}/${native}/replies?$top=50`)]);
    this.#keepAll(chat, { value: [first] });
    return this.#keepAll(chat, replies);
  }
  // One message again, for the files a group message does not bring along itself.
  async readAgain(chat, row) {
    const path = await this.path(chat);
    if (!path || !/^\d+$/.test(row.native ?? '')) return;
    this.#keepAll(chat, { value: [await this.#get(chat, row.root && chat.kind === 'channel' ? `${path}/${row.root}/replies/${row.native}` : `${path}/${row.native}`)] });
  }

  #read(message) {
    const body = message.body ?? {};
    return readMessage({
      html: body.contentType === 'html' ? body.content : null, plain: body.contentType === 'html' ? null : body.content,
      attachments: message.attachments ?? [],
    });
  }
  #keepAll(chat, answer) {
    this.store.transaction(() => { for (const message of answer?.value ?? []) if (message?.id) this.#keep(chat, message); });
    return Boolean(answer?.['@odata.nextLink']);
  }
  #keep(chat, message) {
    if (message.messageType !== 'message') return;
    const { user, application } = message.from ?? {};
    const sender = application?.id ? `28:${application.id.toLowerCase()}` : this.directory.person({ id: user?.id, name: user?.displayName });
    if (!sender) return;
    if (application?.id && sender !== this.account.id) this.store.savePerson({ id: sender, name: application.displayName });
    const ref = refOf(message.id);
    const known = this.store.message(chat.id, ref);
    const content = this.#read(message);
    const subject = message.subject?.trim() ? `**${message.subject.trim()}**\n` : '';
    if (message.deletedDateTime) return void (known ? this.store.change(chat.id, ref, { type: 'recalled', text: '', files: [] }) : null);
    if (known) {
      // What the agent wrote is kept as it wrote it.
      if (known.sender === this.account.id) return;
      const more = content.files.length > known.files.length ? { files: content.files, type: content.type } : null;
      if (more || message.lastEditedDateTime) this.store.change(chat.id, ref, { text: subject + content.text, ...more });
      return;
    }
    this.store.save({
      chat: chat.id, ref, native: message.id, root: message.replyToId && message.replyToId !== message.id ? refOf(message.replyToId) : null,
      sender, at: timeOf(message.id, Date.parse(message.createdDateTime)), type: content.type, text: subject + content.text, files: content.files,
      quote: content.quote?.id && this.store.message(chat.id, refOf(content.quote.id)) ? refOf(content.quote.id) : null, state: 'old',
    });
  }
}
