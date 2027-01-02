// SPDX-License-Identifier: AGPL-3.0
// From what Telegram delivers to what the agent is told.
import { mentionsOf, readMessage } from './content.mjs';
import { clean } from './directory.mjs';
import { keyboard, readChoices } from './format.mjs';
import { digest, messageId } from './ids.mjs';

const TOLD = new Set(['shown', 'sent', 'part']);
const IN = new Set(['creator', 'administrator', 'member', 'restricted']);
const short = text => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > 300 ? `${flat.slice(0, 300)}…` : flat; };
const list = names => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);
// An album is one message to the agent, with all files and captions. Where it was
// forwarded from stands in each part, and is told once.
const together = parts => {
  const [origin] = /^\[forwarded[^\n]*/.exec(parts[0].text) ?? [];
  return {
    text: parts.map(({ text }, index) => (index && origin && `${text}\n`.startsWith(`${origin}\n`) ? text.slice(origin.length + 1) : text)).filter(Boolean).join('\n'),
    files: parts.flatMap(part => part.files).slice(0, 20).map((file, index) => ({ ...file, id: String(index + 1) })),
  };
};
const showReaction = ({ type, emoji }) => (type === 'emoji' ? emoji : type === 'paid' ? '⭐' : 'custom emoji');

export class Inbound {
  #counting = new Map();

  // stopped: a signal that ends what still goes on here.
  constructor({ store, directory, api, stopped }) { Object.assign(this, { store, directory, api, stopped }); }

  // The events one update leads to. Each comes with what to note once Core has it.
  // `rest` are the other messages of an album.
  handle(update, rest = []) {
    const { message, channel_post: post, edited_message: edited, edited_channel_post: editedPost, message_reaction: reaction, callback_query: click, my_chat_member: member } = update;
    if (message ?? post) return this.#message(message ?? post, rest.map(one => one.message ?? one.channel_post));
    if (edited ?? editedPost) return this.#edited(edited ?? editedPost);
    if (reaction) return this.#reacted(reaction);
    if (click) return this.#clicked(click);
    return member ? this.#joined(member) : [];
  }

  #event(chat, { id, kind = 'message.created', at, actor, root = null, message, text, files = [], data, reply = message.id, subject }) {
    const thread = this.directory.topicId(chat, root);
    const { self } = this.directory;
    return {
      id: `tg_${digest(self.id, chat.id, kind, id).slice(0, 24)}`, kind, occurred_at: at,
      subject: subject ?? { type: 'conversation', id: chat.id },
      actor: { id: actor, type: actor === self.id || this.store.person(actor)?.bot ? 'bot' : 'user', name: this.directory.name(actor) },
      conversation: { id: chat.id, type: chat.kind === 'p2p' ? 'p2p' : 'group', tenant_id: self.id, thread_id: thread, external: this.directory.external(chat) },
      message: { parent_id: thread, root_id: thread, thread_root_id: thread, mentions: [], ...message },
      content: { text, attachments: files.map(({ id: key, type, name }) => ({ id: key, type, name })) },
      reply_route: reply ? { action: 'message.reply', input: { message_id: reply } } : null,
      ...(data ? { data } : {}),
    };
  }

  // The topic a message stands in, or the post of a channel that it is a comment on.
  #rootOf(chat, { message_id: own, message_thread_id: id, is_topic_message: topic }) {
    return id && (topic || (id !== own && this.directory.isPost(chat, id))) ? String(id) : null;
  }
  #people(...messages) {
    const { self } = this.directory;
    const people = [];
    for (const { user, username } of messages.flatMap(mentionsOf).slice(0, 100)) {
      const id = user ? this.directory.person(user) : username.toLowerCase() === self.username?.toLowerCase() ? self.id : this.store.personByUsername(username)?.id;
      if (id && !people.some(one => one.id === id)) people.push({ id, name: this.directory.name(id) });
    }
    return people;
  }

  // What a message says, as the agent reads it.
  #read(message) {
    const content = readMessage(message);
    // Telegram sends /start when somebody opens the bot, with what the link held.
    const start = /^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/.exec(content.text);
    if (start) return { ...content, type: 'notice', text: start[1] ? `[pressed Start: ${start[1]}]` : '[pressed Start]' };
    const named = new RegExp(`^(/\\w+)@${this.directory.self.username}(?=\\s|$)`, 'i');
    return { ...content, text: content.text.replace(named, '$1') || (content.files.length ? '' : '[a message of a kind that is not readable here]') };
  }
  #keep(chat, message, state) {
    const ref = String(message.message_id);
    const sender = this.directory.sender(message);
    const content = this.#read(message);
    const row = { text: content.text, files: content.files, type: content.type === 'notice' ? 'text' : content.type };
    const { reply_to_message: parent } = message;
    if (message.is_automatic_forward) this.store.finish(`post:${messageId(chat.id, ref)}`, true);
    const root = this.#rootOf(chat, message);
    const quote = parent && String(parent.message_id) !== root ? String(parent.message_id) : null;
    if (!this.store.save({ chat: chat.id, ref, number: message.message_id, root, sender, at: message.date * 1000, quote, state, ...row })) this.store.change(chat.id, ref, row);
    return { ref, sender, content, quote, root };
  }

  // at: when it came to concern the agent, if that was not when it was written.
  #message(message, rest, at = message.date) {
    const chat = this.directory.chat(message.chat);
    const from = chat && this.directory.sender(message);
    if (!from || from === this.directory.self.id || !message.message_id) return [];
    this.store.enter(chat.id, from);
    if (TOLD.has(this.store.message(chat.id, String(message.message_id))?.state)) return [];
    const notice = this.#service(chat, message);
    if (notice !== undefined) return notice ? this.#notice(chat, message, notice) : [];

    // A message in a topic names the one that opened it, and that has the topic's name.
    const { reply_to_message: parent } = message;
    if (message.is_topic_message) this.store.saveTopic({ chat: chat.id, id: this.#rootOf(chat, message), name: clean(parent?.forum_topic_created?.name) });
    if (parent && parent.chat?.id === message.chat.id && this.directory.sender(parent) && !parent.forum_topic_created && !this.store.message(chat.id, String(parent.message_id))) this.#keep(chat, parent, 'old');

    const first = this.#keep(chat, message, 'old');
    const parts = [first, ...rest.map(one => this.#keep(chat, one, 'part'))].map(({ ref, content }) => ({ ref, text: content.text, files: content.files }));
    const { text, files } = this.#note(chat, parts);

    // What it answers, or the post it is a comment on. Core may have neither.
    const quoted = this.store.message(chat.id, first.quote ?? (message.is_topic_message ? null : first.root));
    const unknown = quoted && !TOLD.has(quoted.state);
    const type = first.content.type;
    return [{ chat: chat.id, shown: [first.ref], event: this.#event(chat, {
      id: first.ref, at: at * 1000, actor: from, root: first.root, files,
      text: [unknown ? `[in reply to ${this.directory.name(quoted.sender)}: "${short(quoted.text || `[${quoted.type}]`)}"]` : '', text].filter(Boolean).join('\n'),
      message: {
        // Core takes a "/" in a private text message as a command to itself. Only the owner gives those.
        id: messageId(chat.id, first.ref), type: type === 'text' && chat.kind === 'p2p' && from !== this.directory.owner?.id ? 'message' : type,
        mentions: this.#people(message, ...rest), ...(quoted ? { parent_id: messageId(chat.id, quoted.ref) } : {}),
      },
      // A post of a channel shows up in its group a second time.
      data: message.is_automatic_forward ? { context_only: true } : quoted?.sender === this.directory.self.id ? { addressed: true } : null,
    }) }];
  }

  // Notes what a message says now, or all those of an album do.
  #note(chat, parts) {
    const now = together(parts);
    if (parts.length > 1) for (const { ref } of parts) this.store.finish(`album:${messageId(chat.id, ref)}`, parts);
    this.store.change(chat.id, parts[0].ref, now);
    return now;
  }

  // What happened to the chat, in words. Null for what is not worth telling, and
  // undefined for a message that somebody wrote.
  #service(chat, message) {
    const { new_chat_members: added, left_chat_member: gone, new_chat_title: title, pinned_message: pinned, forum_topic_created: topic, forum_topic_edited: renamed, migrate_to_chat_id: to, migrate_from_chat_id: from } = message;
    const actor = this.directory.sender(message);
    const person = user => this.directory.name(this.directory.person(user));
    if (added) {
      this.directory.forgetMembers(chat);
      const others = added.filter(user => String(user.id) !== this.directory.self.id);
      for (const { id } of others) this.store.enter(chat.id, String(id));
      if (!others.length) return null;
      const names = list([...others.slice(0, 10).map(person), ...(others.length > 10 ? [`${others.length - 10} more`] : [])]);
      return others.length === 1 && String(others[0].id) === actor ? `[${names} joined]` : `[added ${names}]`;
    }
    if (gone) {
      this.directory.forgetMembers(chat);
      this.store.leave(chat.id, String(gone.id));
      // It may come after the news that the bot is out.
      if (String(gone.id) === this.directory.self.id) { this.store.changeChat(chat.id, { left: 1 }); return null; }
      return String(gone.id) === actor ? `[${person(gone)} left]` : `[removed ${person(gone)}]`;
    }
    if (title) return `[renamed this chat to "${clean(title)}"]`;
    if (pinned) return pinned.date ? `[pinned: "${short(readMessage(pinned).text || 'a file')}"]` : '[pinned a message]';
    if (topic || renamed?.name) {
      const name = clean((topic ?? renamed).name);
      // What is said outside of all topics has a name as well, but no topic.
      if (topic || message.is_topic_message) this.store.saveTopic({ chat: chat.id, id: String(message.message_thread_id ?? message.message_id), name });
      return topic ? `[opened the topic "${name}"]` : `[renamed this topic to "${name}"]`;
    }
    if (to) { this.store.changeChat(chat.id, { moved: String(to) }); this.store.saveChat({ id: String(to), kind: chat.kind, name: chat.name }); return null; }
    if (from) { this.store.changeChat(String(from), { moved: chat.id }); return `[this group is the former chat_id=${from}]`; }
    const words = ['text', 'caption', 'rich_message', 'photo', 'video', 'animation', 'video_note', 'audio', 'voice', 'document', 'sticker', 'venue', 'location', 'contact', 'poll', 'checklist', 'dice', 'story', 'game', 'invoice', 'giveaway', 'paid_media', 'widget', 'external_reply'];
    return words.some(field => message[field] !== undefined) ? undefined : null;
  }
  // In a private chat every line calls the agent, so there a notice is only kept.
  #notice(chat, message, text) {
    const ref = message.message_id ? String(message.message_id) : `n${digest(chat.id, message.date, text).slice(0, 12)}`;
    const actor = this.directory.sender(message);
    const at = message.date * 1000;
    const root = this.#rootOf(chat, message);
    const opens = ref === root;
    this.store.save({ chat: chat.id, ref, number: message.message_id ?? 0, root: opens ? null : root, sender: actor, at, type: 'notice', text, state: 'old' });
    if (chat.kind === 'p2p') return [];
    return [{ chat: chat.id, shown: [ref], event: this.#event(chat, { id: ref, at, actor, root, text, message: { id: messageId(chat.id, ref), type: 'notice' }, data: { context_only: true } }) }];
  }

  #edited(message) {
    const chat = this.directory.chat(message.chat);
    const known = chat && this.store.message(chat.id, String(message.message_id));
    // Without the right to read everything, the bot hears of a message once it is
    // mentioned in it. That may be long after it was written.
    if (!TOLD.has(known?.state)) return chat ? this.#message(message, [], message.edit_date) : [];
    if (known.sender === this.directory.self.id) return [];
    const content = this.#read(message);
    const parts = (this.store.done(`album:${messageId(chat.id, known.ref)}`) ?? [known]).map(part => (part.ref === known.ref ? { ref: part.ref, text: content.text, files: content.files } : part));
    const row = this.store.message(chat.id, parts[0].ref);
    const { text, files } = together(parts);
    const note = () => this.#note(chat, parts);
    // Telegram also tells of changes that cannot be seen, and of each step on a map.
    const [before, after] = [row.files, files].map(all => all.map(file => file.unique).join());
    if ((row.text === text && before === after) || row.state !== 'shown' || content.type === 'location') { note(); return []; }
    const type = files[0]?.type ?? 'message';
    return [{ chat: chat.id, note, event: this.#event(chat, {
      id: [row.ref, message.edit_date, text, after], kind: 'message.edited', at: (message.edit_date ?? message.date) * 1000, actor: row.sender, root: row.root, text, files,
      message: { id: messageId(chat.id, row.ref), type, mentions: this.#people(message) },
      data: message.is_automatic_forward ? { context_only: true } : null,
    }) }];
  }

  // Only a reaction to the last thing the agent said here says something to it.
  #reacted({ chat: native, message_id: id, user, actor_chat: as, date, old_reaction: before, new_reaction: after }) {
    const chat = this.directory.chat(native);
    const row = chat && this.store.message(chat.id, String(id));
    const from = this.directory.person(user ?? as);
    if (row?.state !== 'sent' || !from || from === this.directory.self.id) return [];
    const target = messageId(chat.id, row.ref);
    const last = messageId(chat.id, this.store.newest(chat.id, { root: row.root, sender: this.directory.self.id }).ref);
    if (target !== last && !this.store.done(`parts:${last}`)?.includes(target)) return [];
    const [old, now] = [before, after].map(all => all.map(showReaction));
    const changes = [...now.filter(one => !old.includes(one)).map(one => ['message.reaction.created', '', one]), ...old.filter(one => !now.includes(one)).map(one => ['message.reaction.deleted', 'removed ', one])];
    return changes.map(([kind, sign, emoji]) => ({ chat: chat.id, event: this.#event(chat, {
      id: [row.ref, from, emoji, date], kind, at: date * 1000, actor: from, root: row.root, text: `[${sign}reaction ${emoji}]`, reply: target,
      subject: { type: 'message', id: target },
      message: { id: `re_${digest(target, from, emoji, kind, date).slice(0, 40)}`, type: 'reaction', parent_id: target },
      data: { target_message_id: target, emoji_type: emoji },
    }) }));
  }

  // A button was pressed. Telegram waits for an answer, and shows nobody what was chosen.
  #clicked({ id, from, message, data }) {
    const chat = message && this.directory.chat(message.chat);
    const row = chat && this.store.message(chat.id, String(message.message_id));
    const options = (row && readChoices(row.text)?.options) ?? [];
    const option = options[Number(/^c(\d)$/.exec(data)?.[1])];
    void this.api.call('answerCallbackQuery', { callback_query_id: id, ...(option ? { text: `✓ ${option}`.slice(0, 200) } : {}) }, { patience: 0 }).catch(() => {});
    if (!option) return [];
    const person = this.directory.person(from);
    const key = `votes:${messageId(chat.id, row.ref)}`;
    const votes = this.store.done(key) ?? {};
    const ref = `c${digest(id).slice(0, 12)}`;
    // Once more means the same, unless Core went away before it had this press.
    if (votes[person] === option && this.store.message(chat.id, ref)?.state !== 'old') return [];
    this.store.finish(key, { ...votes, [person]: option });
    void this.#count(chat, row, options, key).catch(() => {});
    // It comes without a time, and stands after all that was said before it.
    const last = this.store.newest(chat.id, { root: row.root }) ?? row;
    const at = Math.max(Math.floor(Date.now() / 1000) * 1000, last.at);
    const text = `[chose: ${option}]`;
    this.store.save({ chat: chat.id, ref, number: last.number, root: row.root, sender: person, at, type: 'choice', text, quote: row.ref, state: 'old' });
    return [{ chat: chat.id, shown: [ref], event: this.#event(chat, { id: ref, at, actor: person, root: row.root, text, message: { id: messageId(chat.id, ref), type: 'choice', parent_id: messageId(chat.id, row.ref) }, data: { addressed: true } }) }];
  }

  // Shows on the buttons what was chosen. Of changes that come while Telegram is
  // busy with one, only the latest state is shown.
  async #count(chat, row, options, key) {
    if (this.#counting.has(key)) return void this.#counting.set(key, true);
    try {
      do {
        this.#counting.set(key, false);
        await this.api.call('editMessageReplyMarkup', { chat_id: chat.id, message_id: row.number, reply_markup: keyboard(options, this.store.done(key), chat.kind === 'p2p') }, { patience: 120_000, signal: this.stopped }).catch(() => {});
      } while (this.#counting.get(key));
    } finally { this.#counting.delete(key); }
  }

  // The bot itself was added somewhere, removed or blocked.
  #joined({ chat: native, from, date, old_chat_member: before, new_chat_member: after }) {
    const inside = member => IN.has(member.status) && member.is_member !== false;
    const chat = this.directory.chat(native, Number(!inside(after)));
    if (!chat || inside(before) === inside(after)) return [];
    this.directory.forgetMembers(chat);
    const text = chat.kind === 'p2p' ? (inside(after) ? '[unblocked this bot]' : '[blocked this bot]') : inside(after) ? `[added this bot to "${this.directory.title(chat)}"]` : '[removed this bot from here]';
    return this.#notice(chat, { from, date }, text);
  }

  // Core has the event: what it told is not told again.
  noted({ chat, shown = [], note = () => {} }) { note(); for (const ref of shown) this.store.change(chat, ref, { state: 'shown' }); }
}
