// SPDX-License-Identifier: AGPL-3.0
// What the agent does in Teams: messages, files, reactions, and looking things up.
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { page, period, Refusal } from './bridge.mjs';
import { fileSize, MISSING } from './content.mjs';
import { within } from './directory.mjs';
import { choiceCard, mentionOf, pictureSize, REACTIONS, readChoices, toTeams } from './format.mjs';
import { digest, isNumber, messageId, refOf, timeOf } from './ids.mjs';

const CONSENT = 'application/vnd.microsoft.teams.card.file.consent';
const shown = name => REACTIONS[name] ?? name;

export class Outbound {
  #turns = new Map();
  #typing = new Map();
  #reacting = Promise.resolve();

  // beat: how often "typing" is shown again.
  constructor({ store, directory, account, api, files, history, logger, pace = 300, beat = 5000 }) {
    Object.assign(this, { store, directory, account, api, files, history, logger, pace, beat });
    this.operations = {
      'message.send': input => this.send(input), 'message.reply': input => this.reply(input),
      'message.react': input => this.react(input), 'message.reaction.delete': input => this.unreact(input),
      'message.retract': input => this.retract(input), 'message.media': input => this.fetch(input),
      'message.search': input => this.search(input), 'chat.list': input => this.chats(input),
      'chat.messages': input => this.messages(input), 'thread.messages': input => this.thread(input),
      'chat.members.list': input => this.members(input),
    };
  }

  // One message at a time per chat, so they stand in the order they were sent.
  #inTurn(chat, work) {
    const turn = (this.#turns.get(chat) ?? Promise.resolve()).then(work);
    const rest = turn.catch(() => {}).then(() => sleep(this.pace, undefined, { ref: false }));
    this.#turns.set(chat, rest);
    void rest.then(() => { if (this.#turns.get(chat) === rest) this.#turns.delete(chat); });
    return turn;
  }

  // Where the messages of a chat are, or in a channel those of one post.
  #activities(chat, root = null) {
    const thread = chat.kind === 'channel' && root ? `;messageid=${this.#native(chat, root)}` : '';
    return `${chat.service}/v3/conversations/${encodeURIComponent(chat.native + thread)}/activities`;
  }
  #native(chat, ref) { return this.store.message(chat.id, ref)?.native ?? ref; }

  async #post(chat, { root = null, quote = null }, activity, row, key) {
    return this.#inTurn(chat.id, async () => {
      this.#stopTyping(chat.id);
      const url = root && chat.kind !== 'channel'
        ? `${chat.service}/v3/conversations/${encodeURIComponent(chat.threads)}/replyChains/${encodeURIComponent(this.#native(chat, root))}`
        : this.#activities(chat, root);
      const quoted = quote && activity.textFormat ? {
        text: `<quoted messageId="${quote.native}"/> ${activity.text}`, entities: [{ type: 'quotedReply', quotedReply: { messageId: quote.native } }, ...(activity.entities ?? [])],
      } : {};
      const { id = null } = await this.api.call('POST', url, { body: { type: 'message', ...activity, ...quoted }, patience: 60_000 });
      const ref = id ? refOf(id) : `s${digest(chat.id, key).slice(0, 24)}`;
      this.store.save({ chat: chat.id, ref, native: id, root, sender: this.account.id, at: timeOf(id, Date.now()), quote: quote?.ref ?? null, state: 'sent', ...row });
      const thread = root && messageId(chat.id, root);
      return { message_id: messageId(chat.id, ref), chat_id: chat.id, ...(thread ? { thread_id: thread, root_id: thread } : {}) };
    });
  }

  async #once(key, work) { return this.store.done(`sent:${key}`) ?? this.store.finish(`sent:${key}`, await work()); }

  send({ chat_id: id, content, idempotency_key: key }) {
    return this.#once(key, async () => this.#say(await this.directory.find(id), {}, content, key));
  }

  // Under a post in a channel, and elsewhere where the message stands: a new thread
  // only when asked for. A quote shows what is meant once more has been said.
  reply({ message_id: id, content, reply_in_thread: threaded = false, idempotency_key: key }) {
    return this.#once(key, async () => {
      const { chat, row } = this.directory.message(id);
      const starts = row.native && (chat.kind === 'channel' || (threaded && chat.threads && isNumber(row.native)));
      const root = row.root ?? (starts ? row.ref : null);
      const last = this.store.newest(chat.id, { thread: root });
      const quote = isNumber(row.native) && last && last.ref !== row.ref ? row : null;
      return this.#say(chat, { root, quote }, content, key);
    });
  }

  async #say(chat, place, content, key) {
    if (content.type === 'file') return this.#file(chat, place, content, key);
    const choices = readChoices(content.text);
    if (choices && (!choices.question || choices.options.length < 2 || choices.options.length > 6)) {
      throw new Refusal('There must be a question and 2 to 6 different options: [choices: question | option | option]');
    }
    const named = new Map();
    for (const { id, name } of content.mentions ?? []) {
      const person = await this.directory.lookUp(id ?? name, chat);
      named.set(person, { id: this.store.person(person)?.native ?? person, name: this.directory.name(person), called: name ?? this.directory.name(person) });
    }
    const people = [...named.values()];
    const said = (choices ? choices.above : content.text).trim() || people.map(({ name }) => `@${name}`).join(' ');
    const text = toTeams(choices ? choices.above : content.text, people);
    const write = under => this.#post(chat, place, { text, textFormat: 'extendedmarkdown', ...(people.length ? { entities: people.map(mentionOf) } : {}) }, { type: 'text', text: said }, under);
    if (!choices) {
      if (!text) throw new Refusal('The message is empty');
      return write(key);
    }
    // Teams takes a message with a text and a card apart, and then tells no id. In a
    // channel the card stands under the text, or it would be a post of its own.
    let at = place;
    let above = null;
    if (text) {
      above = (await this.#once(`${key}:text`, () => write(`${key}:text`))).message_id;
      const { row } = this.directory.message(above);
      at = { root: place.root ?? (chat.kind === 'channel' && row.native ? row.ref : null) };
    }
    const { question, options } = choices;
    const card = await this.#post(chat, at, { summary: question, attachments: [choiceCard(choices)] }, { type: 'choices', text: `[choices: ${[question, ...options].join(' | ')}]` }, key);
    if (above) this.store.finish(`parts:${card.message_id}`, [card.message_id, above]);
    return card;
  }

  // Teams shows small pictures anywhere. Any other file goes to one person, who is
  // asked to accept it, and only then into their OneDrive.
  async #file(chat, place, { path: file, name }, key) {
    const { size } = fs.statSync(file);
    const bytes = size <= 1e6 ? fs.readFileSync(file) : null;
    const picture = bytes && pictureSize(bytes);
    if (picture && Math.max(picture.width, picture.height) <= 1024) {
      return this.#post(chat, place, { attachments: [{ contentType: picture.type, name, contentUrl: `data:${picture.type};base64,${bytes.toString('base64')}` }] },
        { type: 'image', text: `[picture: ${name}]` }, key);
    }
    if (chat.kind !== 'p2p') {
      throw new Refusal(/\.(png|jpe?g|gif)$/i.test(name) ? 'Teams shows pictures of at most 1024×1024 pixels and 1 MB here. Make it smaller and send it again'
        : 'Teams takes files from an app in private chats only. Send it to somebody there, or write what it says');
    }
    if (!size) throw new Refusal('The file is empty');
    const offer = this.files.offer(chat, { path: file, name, size }, key);
    const context = { offer: offer.id };
    return this.#post(chat, place, { attachments: [{ contentType: CONSENT, name, content: { description: name, sizeInBytes: size, acceptContext: context, declineContext: context } }] },
      { type: 'file', text: `[file: ${name}, ${fileSize(size)}]` }, key);
  }

  // Two names may stand for one picture, which goes with the last of them. One after
  // the other, as the agent may do two things at once, and Teams takes two reactions
  // a second from an app, over all chats.
  #mark(chat, row, name, set) {
    const key = `reactions:${messageId(chat.id, row.ref)}`;
    let pace = 0;
    const turn = this.#reacting.then(async () => {
      const before = this.store.done(key) ?? [];
      const others = before.filter(one => one !== name);
      if ((set || others.length < before.length) && !others.some(one => shown(one) === shown(name))) {
        pace = this.pace && 500;
        await this.api.call(set ? 'PUT' : 'DELETE', `${this.#activities(chat, row.root ?? (chat.kind === 'channel' ? row.ref : null))}/${encodeURIComponent(row.native)}/reactions/${encodeURIComponent(shown(name))}`);
      }
      this.store.finish(key, set ? [...others, name] : others);
    });
    this.#reacting = turn.catch(() => {}).then(() => pace && sleep(pace, undefined, { ref: false }));
    return turn;
  }
  async react({ message_id: id, emoji_type: type }) {
    const { chat, row } = this.directory.message(id);
    if (!row.native) throw new Refusal('This line is a notice, not a message');
    const name = Object.keys(REACTIONS).find(one => one.toLowerCase() === type.toLowerCase()) ?? type.toLowerCase();
    const working = name === 'OnIt';
    if (working) this.#type(chat, id);
    try { await this.#mark(chat, row, name, true); } catch (error) {
      // "Typing" alone shows as well that the agent is at it.
      if (!working) throw error;
      this.logger.info('not_marked', { error });
    }
    return { message_id: id, reaction_id: name };
  }
  async unreact({ message_id: id, reaction_id: name }) {
    const { chat, row } = this.directory.message(id);
    if (name === 'OnIt') this.#stopTyping(chat.id, id);
    await this.#mark(chat, row, name, false);
    return { message_id: id, reaction_id: name };
  }

  // "typing" lasts seconds and is not shown in channels. When more is said, Core marks
  // the new message before it takes the mark off the former one.
  #type(chat, on) {
    if (chat.kind === 'channel') return;
    clearInterval(this.#typing.get(chat.id)?.timer);
    const show = () => { void within(5000, this.api.call('POST', this.#activities(chat), { body: { type: 'typing' }, patience: 0 })); };
    show();
    const end = Date.now() + 600_000;
    this.#typing.set(chat.id, { on, timer: setInterval(() => (Date.now() < end ? show() : this.#stopTyping(chat.id)), this.beat).unref() });
  }
  #stopTyping(chat, on = null) {
    const typing = this.#typing.get(chat);
    if (!typing || (on && typing.on !== on)) return;
    clearInterval(typing.timer);
    this.#typing.delete(chat);
  }
  stop() { for (const chat of [...this.#typing.keys()]) this.#stopTyping(chat); }

  async retract({ message_id: id }) {
    const { chat, row } = this.directory.message(id);
    if (row.state !== 'sent') throw new Refusal('Only messages you sent can be taken back');
    for (const part of this.store.done(`parts:${id}`) ?? [id]) {
      const { row: one } = this.directory.message(part);
      if (one.type === 'recalled') continue;
      if (!one.native) throw new Refusal('Teams gave no id for this message, so it cannot be taken back');
      await this.api.call('DELETE', `${this.#activities(chat, one.root ?? (chat.kind === 'channel' ? one.ref : null))}/${encodeURIComponent(one.native)}`);
      this.store.change(chat.id, one.ref, { type: 'recalled', text: '', files: [] });
    }
    return { message_id: id, retracted: true };
  }

  async fetch({ message_id: id, key = null }) {
    const { chat, row } = this.directory.message(id);
    if (chat.kind !== 'p2p' && (!row.files.length || row.text.includes(MISSING))) await within(10_000, this.history.readAgain(chat, row));
    const all = this.store.message(chat.id, row.ref).files;
    const files = key ? all.filter(file => file.id === key) : all;
    if (!files.length) throw new Refusal(`This message has no file${chat.kind === 'p2p' ? '' : ' that the app may read'}`);
    const media = [];
    const problems = [];
    for (const file of files) {
      try { media.push(await this.files.get(chat, row.ref, file)); } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        problems.push(`${file.name}: ${error.message}`);
      }
    }
    if (!media.length) throw new Refusal(problems.join('\n'));
    return { media, ...(problems.length ? { notice: problems.join('\n') } : {}) };
  }

  #row = row => ({
    message_id: messageId(row.chat, row.ref), chat_id: row.chat, create_time: new Date(row.at).toISOString(), msg_type: row.type,
    sender: { id: row.sender, name: this.directory.name(row.sender), type: row.sender.startsWith('28:') ? 'bot' : 'user' },
    content: [row.type === 'recalled' ? '[recalled]' : row.text, ...row.files.map(file => `[attachment type=${file.type} id=${file.id}]`), row.quote ? `[in reply to message_id=${messageId(row.chat, row.quote)}]` : '']
      .filter(Boolean).join(' ').replace(/\s*\n\s*/g, ' ⏎ '),
    // In a channel every post is the start of a thread.
    thread_id: row.root || row.chat.startsWith('channel_') ? messageId(row.chat, row.root ?? row.ref) : null,
    conversation: { id: row.chat, tenant_id: this.account.tenantId, thread_id: row.root && messageId(row.chat, row.root) },
  });
  async messages({ chat_id: id, limit = 20 }) {
    const chat = await this.directory.find(id);
    const more = await within(12_000, this.history.read(chat, limit), false);
    const { messages, has_more } = page(this.store.history(chat.id, limit + 1).map(this.#row), limit);
    return { messages, has_more: has_more || more };
  }
  // The message that starts the thread, if it can be had, and the latest under it.
  async thread({ thread_id: id, limit = 50 }) {
    const { chat, ref } = this.directory.place(id);
    const root = this.store.message(chat.id, ref)?.root ?? ref;
    const more = await within(12_000, this.history.readThread(chat, root), false);
    const first = [this.store.message(chat.id, root)].filter(Boolean);
    const { messages, has_more } = page([...first, ...this.store.thread(chat.id, root, limit + 1)].map(this.#row), limit);
    if (!messages.length) throw new Refusal('No such Teams message here');
    return { messages: [...messages.splice(0, first.length), ...messages.reverse()], has_more: has_more || more };
  }
  async search({ query, chat_id: id = null, limit = 20, ...range }) {
    return page(this.store.search(query, { chat: id && (await this.directory.find(id)).id, ...period(range), limit: limit + 1 }).map(this.#row), limit);
  }

  async chats({ query = '', limit = 100 }) {
    await this.directory.readTeams();
    const all = this.store.chats();
    const names = [];
    for (let at = 0; at < all.length; at += 8) names.push(...await Promise.all(all.slice(at, at + 8).map(chat => this.directory.title(chat))));
    const wanted = query.toLocaleLowerCase().trim();
    const found = all.map((chat, index) => ({ chat, name: names[index] })).filter(({ name }) => name.toLocaleLowerCase().includes(wanted));
    return {
      has_more: found.length > limit,
      chats: found.slice(0, limit).map(({ chat, name }) => {
        const outside = chat.person && (chat.person === this.directory.owner?.id ? 0 : this.store.person(chat.person)?.outside ?? null);
        return { chat_id: chat.id, name, chat_status: 'normal', chat_type: chat.kind === 'p2p' ? 'p2p' : 'group', ...(outside === null ? {} : { external: Boolean(outside) }) };
      }),
    };
  }
  async members({ chat_id: id, limit = 200 }) {
    const chat = await this.directory.find(id);
    const { people, complete } = await this.directory.members(chat);
    const everyone = [this.account.id, ...people];
    return {
      chat_id: chat.id, has_more: !complete || everyone.length > limit, next_cursor: null,
      members: everyone.slice(0, limit).map(person => ({
        user_id: person, name: this.directory.name(person) + (this.store.person(person)?.outside ? ' (from outside)' : ''), is_bot: person === this.account.id, is_self: person === this.account.id, deleted: false,
      })),
    };
  }
}
