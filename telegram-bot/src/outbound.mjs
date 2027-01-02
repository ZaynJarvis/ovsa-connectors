// SPDX-License-Identifier: AGPL-3.0
// What the agent does in Telegram: messages, files, reactions, and looking things up.
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { page, period, Refusal } from './bridge.mjs';
import { fileSize } from './content.mjs';
import { waysToSend } from './files.mjs';
import { keyboard, reactionOf, REACTIONS, readChoices, readTopic, toTelegram, visible } from './format.mjs';
import { messageId } from './ids.mjs';

const isMessage = row => /^\d+$/.test(row.ref);

export class Outbound {
  #turns = new Map();
  #typing = new Map();

  // beat: how often "typing" is shown again.
  constructor({ store, directory, api, files, logger, pace = 1000, beat = 4500 }) {
    Object.assign(this, { store, directory, api, files, logger, pace, beat });
    this.operations = {
      'message.send': input => this.send(input), 'message.reply': input => this.reply(input),
      'message.react': input => this.react(input), 'message.reaction.delete': input => this.unreact(input),
      'message.retract': input => this.retract(input), 'message.media': input => this.fetch(input),
      'message.search': input => this.search(input), 'chat.list': input => this.chats(input),
      'chat.messages': input => this.messages(input), 'thread.messages': input => this.thread(input),
      'chat.members.list': input => this.members(input),
    };
  }

  // One message at a time per chat, and not faster than Telegram likes it.
  #inTurn(key, work, pace = this.pace) {
    const turn = (this.#turns.get(key) ?? Promise.resolve()).then(work);
    const rest = turn.catch(() => {}).then(() => pace && sleep(pace, undefined, { ref: false }));
    this.#turns.set(key, rest);
    void rest.then(() => { if (this.#turns.get(key) === rest) this.#turns.delete(key); });
    return turn;
  }

  // Requests name a topic. Comments go by the message they answer.
  #inTopic(chat, root) { return root && this.store.topic(chat.id, root) ? { message_thread_id: Number(root) } : {}; }

  // Sends one message the first way Telegram takes it. `row` is how it is noted.
  async #post({ chat, root, quote }, ways) {
    return this.#inTurn(chat.id, async () => {
      this.#stopTyping(chat.id);
      for (let index = 0; ; index += 1) {
        const { method, params, file, row } = ways[index];
        const topic = this.#inTopic(chat, root);
        const about = quote?.number ?? (root && !topic.message_thread_id ? Number(root) : null);
        const place = { chat_id: chat.id, ...topic, ...(about ? { reply_parameters: { message_id: about, allow_sending_without_reply: true } } : {}) };
        try {
          const sent = await this.api.call(method, { ...place, ...params }, { file, timeout: 90_000, patience: 60_000 });
          const ref = String(sent.message_id);
          this.store.saveChat({ id: chat.id, kind: chat.kind, name: chat.name, left: 0 });
          this.store.save({ chat: chat.id, ref, number: sent.message_id, root, sender: this.directory.self.id, at: sent.date * 1000, quote: quote?.ref ?? null, state: 'sent', ...row });
          const thread = this.directory.topicId(chat, root);
          return { message_id: messageId(chat.id, ref), chat_id: chat.id, ...(thread ? { thread_id: thread, root_id: thread } : {}) };
        } catch (error) {
          if (error.moved) {
            this.store.saveChat({ id: chat.id, kind: chat.kind, name: chat.name });
            this.store.changeChat(chat.id, { moved: String(error.moved) });
            return this.#post({ chat: this.directory.now(this.store.chat(chat.id)), root: null, quote: null }, ways);
          }
          if (/can't initiate conversation/i.test(error.description ?? '')) throw this.directory.stranger();
          if (error.code !== 400 || index + 1 === ways.length) throw error;
          this.logger.warn('sent_another_way', { method, error });
        }
      }
    });
  }

  async #once(key, work) { return this.store.done(`sent:${key}`) ?? this.store.finish(`sent:${key}`, await work()); }
  send({ chat_id: id, content, idempotency_key: key }) {
    return this.#once(key, async () => this.#say({ ...await this.directory.find(id), quote: null }, content, key));
  }
  // In the topic of the message, if it has one. A quote shows what is meant once
  // more has been said, and keeps a comment among the comments. What answers
  // something in a group may be one, on a post the bot never saw.
  reply({ message_id: id, content, idempotency_key: key }) {
    return this.#once(key, async () => {
      const { chat: was, row, root } = this.directory.place(id);
      const { chat } = await this.directory.find(was.id);
      if (chat.id !== was.id) return this.#say({ chat, root: null, quote: null }, content, key);
      const last = this.store.newest(chat.id, { root });
      const comment = root ? !this.store.topic(chat.id, root) : chat.kind === 'group' && row?.quote;
      const quote = row && isMessage(row) && row.ref !== root && last && (comment || last.ref !== row.ref) ? row : null;
      return this.#say({ chat, root, quote }, content, key);
    });
  }

  async #say(place, content, key) {
    if (content.type === 'file') return this.#file(place, content);
    const topic = readTopic(content.text);
    if (!topic) return this.#text(place, content.text, content.mentions);
    if (!topic.rest.trim()) throw new Refusal('There must be a message under [topic: name]');
    const root = this.store.done(`topic:${key}`) ?? this.store.finish(`topic:${key}`, await this.#openTopic(place.chat, topic.name));
    return this.#text({ chat: place.chat, root, quote: null }, topic.rest, content.mentions);
  }
  async #openTopic(chat, name) {
    const { message_thread_id: id } = await this.api.call('createForumTopic', { chat_id: chat.id, name });
    this.store.saveTopic({ chat: chat.id, id: String(id), name });
    return String(id);
  }

  async #text(place, text, mentions = []) {
    const named = new Map();
    for (const { id, name } of mentions) {
      const person = await this.directory.lookUp(id ?? name, place.chat);
      named.set(person, { id: person, name: this.directory.name(person), username: this.store.person(person)?.username, called: name ?? this.directory.name(person) });
    }
    const people = [...named.values()];
    const choices = readChoices(text);
    if (choices && (!choices.question || choices.options.length < 2 || choices.options.length > 8)) throw new Refusal('There must be a question and 2 to 8 different options: [choices: question | option | option]');
    const { rich, parts } = toTelegram(choices ? [choices.above, `**${choices.question}**`].filter(Boolean).join('\n\n') : text, people);
    if (!parts.length) throw new Refusal('The message is empty');
    const buttons = choices ? { reply_markup: keyboard(choices.options) } : {};
    const row = { type: choices ? 'choices' : 'text', text };
    if (rich) {
      try { return await this.#post(place, [{ method: 'sendRichMessage', params: { rich_message: { html: rich }, ...buttons }, row }]); } catch (error) {
        if (error.code !== 400) throw error;
        this.logger.warn('not_sent_as_rich', { error });
      }
    }
    const sent = [];
    for (const [index, part] of parts.entries()) {
      const last = index + 1 === parts.length;
      const params = { link_preview_options: { is_disabled: true }, ...(last ? buttons : {}) };
      const noted = parts.length === 1 ? row : { type: last ? row.type : 'text', text: last && choices ? `${visible(part)}\n[choices: ${[choices.question, ...choices.options].join(' | ')}]` : visible(part) };
      // Each part of a comment on a post the bot never saw has to answer something.
      sent.push(await this.#post(index && (place.root || !place.quote?.quote) ? { ...place, quote: null } : place, [
        { method: 'sendMessage', params: { ...params, text: part, parse_mode: 'HTML' }, row: noted }, { method: 'sendMessage', params: { ...params, text: visible(part) }, row: noted },
      ]));
    }
    if (sent.length > 1) this.store.finish(`parts:${sent.at(-1).message_id}`, sent.map(one => one.message_id));
    return sent.at(-1);
  }

  async #file(place, { path, name }) {
    const { size } = fs.statSync(path);
    if (!size) throw new Refusal('The file is empty');
    return this.#post(place, waysToSend({ name, size }).map(({ method, field, type, words }) => ({
      method, params: {}, file: { field, path, name }, row: { type, text: `[${words}: ${name}, ${fileSize(size)}]` },
    })));
  }

  // A bot has one reaction on a message. The one before it comes back when it goes.
  // `on` is what it was asked for: several clicks can stand for one message. One
  // after the other, as the agent may do two things at once.
  #mark(chat, row, { name, on }, set) {
    const key = `reactions:${messageId(chat.id, row.ref)}`;
    return this.#inTurn(key, async () => {
      const before = this.store.done(key) ?? [];
      const others = before.filter(one => one.name !== name || one.on !== on);
      const after = set ? [...others, { name, on }] : others;
      const [old, emoji] = [before, after].map(all => REACTIONS[all.at(-1)?.name]);
      if (old !== emoji) await this.api.call('setMessageReaction', { chat_id: chat.id, message_id: row.number, reaction: emoji ? [{ type: 'emoji', emoji }] : [] });
      this.store.finish(key, after);
    }, 0);
  }
  // A click stands for the message with the buttons.
  #marked(id) {
    const { chat, row, root } = this.directory.message(id);
    const target = row.type === 'choice' ? this.store.message(chat.id, row.quote) : row;
    if (!target || !isMessage(target)) throw new Refusal('This line is a notice, not a message');
    return { chat, row: target, root };
  }
  async react({ message_id: id, emoji_type: type }) {
    const { chat, row, root } = this.#marked(id);
    const name = reactionOf(type);
    if (!name) throw new Refusal(`Telegram has no reaction ${type}. There are: ${Object.keys(REACTIONS).join(', ')}`);
    const working = name === 'OnIt';
    if (working) this.#type(chat, root, id);
    try { await this.#mark(chat, row, { name, on: id }, true); } catch (error) {
      // Where a group does not allow it, "typing" alone shows that the agent is at it.
      if (!working) throw error;
      this.logger.info('not_marked', { error });
    }
    return { message_id: id, reaction_id: name };
  }
  async unreact({ message_id: id, reaction_id: name }) {
    const { chat, row } = this.#marked(id);
    if (name === 'OnIt') this.#stopTyping(chat.id, id);
    await this.#mark(chat, row, { name, on: id }, false);
    return { message_id: id, reaction_id: name };
  }

  // "typing" lasts five seconds and is not shown in channels. When more is said, Core
  // marks the new message before it takes the mark off the former one.
  #type(chat, root, on) {
    if (chat.kind === 'channel') return;
    clearInterval(this.#typing.get(chat.id)?.timer);
    const show = () => { void this.api.call('sendChatAction', { chat_id: chat.id, ...this.#inTopic(chat, root), action: 'typing' }, { timeout: 5000, patience: 0 }).catch(() => {}); };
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
    if (row.type === 'recalled') return { message_id: id, retracted: true };
    for (const part of this.store.done(`parts:${id}`) ?? [id]) {
      const { row: one } = this.directory.message(part);
      await this.api.call('deleteMessage', { chat_id: chat.id, message_id: one.number });
      this.store.change(chat.id, one.ref, { type: 'recalled', text: '', files: [] });
    }
    return { message_id: id, retracted: true };
  }

  async fetch({ message_id: id, key = null }) {
    const { row } = this.directory.message(id);
    const files = key ? row.files.filter(file => file.id === key) : row.files;
    if (!files.length) throw new Refusal('This message has no file');
    const media = [];
    const problems = [];
    for (const file of files) {
      try { media.push(await this.files.get(file)); } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        problems.push(`${file.name}: ${error.message}`);
      }
    }
    if (!media.length) throw new Refusal(problems.join('\n'));
    return { media, ...(problems.length ? { notice: problems.join('\n') } : {}) };
  }

  #row = row => {
    const thread = row.root && messageId(row.chat, row.root);
    return {
      message_id: messageId(row.chat, row.ref), chat_id: row.chat, create_time: new Date(row.at).toISOString(), msg_type: row.type,
      sender: { id: row.sender, name: this.directory.name(row.sender), type: row.sender === this.directory.self.id || this.store.person(row.sender)?.bot ? 'bot' : 'user' },
      content: [row.type === 'recalled' ? '[recalled]' : row.text, ...row.files.map(file => `[attachment type=${file.type} id=${file.id}]`), row.quote ? `[in reply to message_id=${messageId(row.chat, row.quote)}]` : '']
        .filter(Boolean).join(' ').replace(/\s*\n\s*/g, ' ⏎ '),
      thread_id: thread, conversation: { id: row.chat, tenant_id: this.directory.self.id, thread_id: thread },
    };
  };
  async messages({ chat_id: id, limit = 20 }) {
    const { chat, root } = await this.directory.find(id);
    return page((root ? this.store.topicHistory(chat.id, root, limit + 1) : this.store.history(chat.id, limit + 1)).map(this.#row), limit);
  }
  async thread({ thread_id: id, limit = 50 }) {
    const { chat, root } = this.directory.place(id);
    if (!root) throw new Refusal('This message does not stand in a topic');
    const { messages, has_more } = page(this.store.topicHistory(chat.id, root, limit + 1).map(this.#row), limit);
    return { messages: messages.reverse(), has_more };
  }
  async search({ query, chat_id: id = null, limit = 20, ...range }) {
    const { chat, root } = id ? await this.directory.find(id) : {};
    return page(this.store.search(query, { chat: chat?.id, root, ...period(range), limit: limit + 1 }).map(this.#row), limit);
  }

  // Topics stand under their group, each with an id to write to.
  async chats({ query = '', limit = 100 }) {
    const wanted = query.toLocaleLowerCase().trim();
    const found = this.store.chats().flatMap(chat => [null, ...this.store.topics(chat.id).map(topic => topic.id)].map(root => ({ chat, root, name: this.directory.title(chat, root) })))
      .filter(({ name }) => name.toLocaleLowerCase().includes(wanted));
    return {
      has_more: found.length > limit,
      chats: found.slice(0, limit).map(({ chat, root, name }) => ({
        chat_id: this.directory.topicId(chat, root) ?? chat.id, name, chat_status: 'normal', chat_type: chat.kind === 'p2p' ? 'p2p' : 'group', external: this.directory.external(chat),
      })),
    };
  }
  async members({ chat_id: id, limit = 200 }) {
    const { chat } = await this.directory.find(id);
    const { self } = this.directory;
    const { people, complete } = await this.directory.members(chat);
    const everyone = [self.id, ...people];
    return {
      chat_id: chat.id, has_more: !complete || everyone.length > limit, next_cursor: null,
      members: everyone.slice(0, limit).map(person => {
        const { username, bot } = this.store.person(person) ?? {};
        const handle = person === self.id ? self.username : username;
        return { user_id: person, name: [this.directory.name(person), handle && `@${handle}`].filter(Boolean).join(' '), is_bot: person === self.id || Boolean(bot), is_self: person === self.id, deleted: false };
      }),
    };
  }
}
