// SPDX-License-Identifier: AGPL-3.0
// From what Teams delivers to what the agent is told.
import { describe } from './bridge.mjs';
import { MISSING, readMessage, withNames } from './content.mjs';
import { clean, within } from './directory.mjs';
import { showReaction } from './format.mjs';
import { digest, messageId, refOf, timeOf } from './ids.mjs';

const TOLD = new Set(['shown', 'sent']);
const short = text => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > 300 ? `${flat.slice(0, 300)}…` : flat; };
const list = names => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);
const when = activity => Date.parse(activity.timestamp) || Date.now();
const isPersonal = ({ id }) => /^(29:|28:|8:|[0-9a-f]{8}-)/i.test(id ?? '');

// What was clicked on a card, where Teams gives the card's data or its text.
function choiceOf({ value, text }) {
  let data = value;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
  return String(data?.choice ?? text ?? '').trim();
}

export class Inbound {
  #handing = new Set();

  // report(record) has a record of its own handled in turn, like what Teams delivers.
  constructor({ store, directory, account, api, files, history, logger, report }) { Object.assign(this, { store, directory, account, api, files, history, logger, report }); }

  // The events one activity leads to. Each comes with what to note once Core has it.
  async handle(activity) {
    const { recipient } = activity;
    if (recipient?.id?.toLowerCase() === this.account.id && recipient.name && recipient.name !== this.store.setting('self')?.name) this.store.set('self', { name: recipient.name });
    switch (activity.type) {
      case 'message': return this.#message(activity);
      case 'messageUpdate': return this.#edited(activity);
      case 'messageDelete': return this.#deleted(activity);
      case 'messageReaction': return this.#reacted(activity);
      case 'conversationUpdate': return this.#changed(activity);
      case 'installationUpdate': return this.#installed(activity);
      case 'invoke': return this.#consented(activity);
      case 'handedOver': return this.#handedOver(activity);
      default: return [];
    }
  }

  async #event(chat, { id, kind = 'message.created', at, actor, root = null, message, text, files = [], data, reply = message.id, subject }) {
    const external = await this.directory.external(chat);
    const thread = root && messageId(chat.id, root);
    return {
      id: `ms_${digest(chat.id, kind, id).slice(0, 24)}`, kind, occurred_at: at,
      subject: subject ?? { type: 'conversation', id: chat.id },
      ...(actor ? { actor: { id: actor, type: actor === this.account.id ? 'bot' : 'user', name: this.directory.name(actor) } } : {}),
      conversation: { id: chat.id, type: chat.kind === 'p2p' ? 'p2p' : 'group', tenant_id: this.account.tenantId, thread_id: thread, ...(external === undefined ? {} : { external }) },
      message: { parent_id: thread, root_id: thread, thread_root_id: thread, mentions: [], ...message },
      content: { text, attachments: files.map(({ id: key, type, name }) => ({ id: key, type, name })) },
      reply_route: reply ? { action: 'message.reply', input: { message_id: reply } } : null,
      ...(data ? { data } : {}),
    };
  }

  // The thread a message stands in, by the message that starts it. What is about
  // another message, such as a click on a card, stands where that one does.
  #root(chat, { id, conversation, channelData, replyToId, value }) {
    const root = channelData?.replyChain?.id ?? (chat.kind === 'channel' ? /;messageid=(\w+)/i.exec(conversation.id)?.[1] : null);
    if (!root || root === id) return null;
    const click = value !== undefined && value !== null;
    return click && chat.kind !== 'channel' && (root === replyToId || !/^[1-9]\d*$/.test(replyToId ?? '')) ? null : refOf(root);
  }

  #read(activity) {
    const attachments = activity.attachments ?? [];
    const quoted = activity.entities?.find(one => one.type === 'quotedReply')?.quotedReply;
    return readMessage({
      html: attachments.find(one => one.contentType === 'text/html')?.content, plain: activity.text, attachments,
      quoted: quoted?.messageId ? { id: quoted.messageId, sender: { id: quoted.senderId ?? null, name: quoted.senderName ?? null }, text: quoted.preview ?? '' } : null,
    });
  }
  async #people(chat, entities) {
    const people = [];
    for (const { type, mentioned } of (entities ?? []).slice(0, 100)) {
      if (type !== 'mention' || !mentioned || !isPersonal(mentioned)) continue;
      const id = await this.directory.meet(chat, mentioned);
      if (id && !people.some(one => one.id === id)) people.push({ id, name: this.directory.name(id) });
    }
    return people;
  }

  // at: when it came to concern the agent, if that was not when it was written.
  async #message(activity, at = null) {
    const chat = this.directory.chat(activity);
    const from = chat && this.directory.person(activity.from);
    if (!from || from === this.account.id) return [];
    const ref = refOf(activity.id);
    if (TOLD.has(this.store.message(chat.id, ref)?.state)) return [];

    const root = this.#root(chat, activity);
    const people = await this.#people(chat, activity.entities);
    const click = activity.value && this.store.message(chat.id, refOf(activity.replyToId ?? ''));
    const chosen = click?.type === 'choices' ? choiceOf(activity) : null;
    const read = chosen ? { text: `[chose: ${chosen}]`, files: [], type: 'choice', quote: null } : this.#read(activity);
    const parent = chosen ? click : read.quote && this.#quoted(chat, read.quote);
    const written = timeOf(activity.id, when(activity));
    const { text, files, type } = await this.#keep(chat, { ref, native: activity.id, root, sender: from, at: written, quote: parent?.ref ?? null, state: 'old' }, read);

    const unknown = parent && !TOLD.has(parent.state);
    return [{ chat: chat.id, shown: [ref], event: await this.#event(chat, {
      id: ref, at: at ?? written, actor: from, root, files,
      text: [unknown ? `[in reply to ${parent.ref ? '' : 'what they say '}${parent.sender ? this.directory.name(parent.sender) : 'somebody'}${parent.ref ? '' : ' wrote'}: "${short(parent.text || `[${parent.type}]`)}"]` : '', text].filter(Boolean).join('\n'),
      message: {
        // Core takes a "/" in a private text message as a command to itself. Only the owner gives those.
        id: messageId(chat.id, ref), type: type === 'text' && chat.kind === 'p2p' && from !== this.directory.owner?.id ? 'message' : type,
        mentions: people, ...(parent?.ref ? { parent_id: messageId(chat.id, parent.ref) } : {}),
      },
      data: parent?.sender === this.account.id ? { addressed: true } : null,
    }) }];
  }

  // Notes what a message says and brings along. In groups and channels it only
  // marks where a file is: Graph knows which, at once or a little later.
  async #keep(chat, row, { text, files, type, missing }) {
    const said = text || (files.length || missing ? '' : '[a message without readable content]');
    if (!this.store.save({ chat: chat.id, ...row, text: said, files, type })) this.store.change(chat.id, row.ref, { text: said, files, type });
    if (missing) {
      if (chat.kind !== 'p2p') await within(5000, this.history.readAgain(chat, row));
      const now = this.store.message(chat.id, row.ref);
      if (now.files.length <= files.length) this.store.change(chat.id, row.ref, { text: [now.text, MISSING].filter(Boolean).join('\n') });
    }
    const kept = this.store.message(chat.id, row.ref);
    this.files.keep(chat, row.ref, kept.files);
    return kept;
  }

  // What is quoted. Of something this bot never saw there is only what the sender
  // says was said, and it has no row.
  #quoted(chat, { id, sender, text }) {
    const known = this.store.message(chat.id, refOf(id));
    if (known) return known;
    const own = /^(?:8:)?(28:[0-9a-f-]{36})$/i.exec(sender.id ?? '')?.[1].toLowerCase() === this.account.id;
    return { sender: own ? this.account.id : this.directory.person({ id: String(sender.id ?? '').replace(/^8:orgid:/i, ''), name: sender.name }), text, type: 'text' };
  }

  async #edited(activity) {
    const chat = this.directory.chat(activity);
    // Teams may say that a message changed without saying how.
    if (!chat || (activity.text === undefined && !activity.attachments?.length)) return [];
    const row = this.store.message(chat.id, refOf(activity.id));
    // Without the right to read everything, the bot hears of a message once it is
    // mentioned in it. That may be long after it was written.
    if (!TOLD.has(row?.state)) return this.#message(activity, when(activity));
    const from = this.directory.person(activity.from);
    if (row.sender !== from) return [];
    const people = await this.#people(chat, activity.entities);
    const read = this.#read(activity);
    // The files it had are still there where the new text marks a place for them.
    if (read.missing && row.files.length) Object.assign(read, { files: row.files, type: row.type, text: withNames(read.text, row.files), missing: false });
    const content = await this.#keep(chat, row, read);
    if (row.state !== 'shown') return [];
    return [{ chat: chat.id, event: await this.#event(chat, {
      id: [row.ref, activity.timestamp, content.text], kind: 'message.edited', at: when(activity), actor: from, root: row.root, text: content.text, files: content.files,
      message: { id: messageId(chat.id, row.ref), type: content.type === 'text' ? 'message' : content.type, mentions: people },
    }) }];
  }

  async #deleted(activity) {
    const chat = this.directory.chat(activity);
    const row = chat && this.store.message(chat.id, refOf(activity.id));
    if (!row) return [];
    this.store.change(chat.id, row.ref, { type: 'recalled', text: '', files: [] });
    if (row.state !== 'shown') return [];
    const target = messageId(chat.id, row.ref);
    return [{ chat: chat.id, event: await this.#event(chat, {
      id: [row.ref, activity.timestamp], kind: 'message.recalled', at: when(activity), actor: row.sender, root: row.root, text: '[recalled a message]', reply: null,
      subject: { type: 'message', id: target }, message: { id: `rc_${digest(target).slice(0, 40)}`, type: 'recall', parent_id: target },
      data: { target_message_id: target },
    }) }];
  }

  // Only a reaction to the last thing the agent said here says something to it.
  async #reacted(activity) {
    const chat = this.directory.chat(activity);
    const row = chat && this.store.message(chat.id, refOf(activity.replyToId ?? ''));
    if (row?.state !== 'sent') return [];
    const thread = row.root ?? (chat.kind === 'channel' ? row.ref : null);
    const target = messageId(chat.id, row.ref);
    const last = messageId(chat.id, this.store.newest(chat.id, { thread, sender: this.account.id }).ref);
    if (target !== last && !this.store.done(`parts:${last}`)?.includes(target)) return [];
    const from = await this.directory.meet(chat, activity.from);
    if (!from || from === this.account.id) return [];
    const items = [];
    for (const [key, kind, sign] of [['reactionsAdded', 'message.reaction.created', ''], ['reactionsRemoved', 'message.reaction.deleted', 'removed ']]) {
      for (const { type } of activity[key] ?? []) {
        items.push({ chat: chat.id, event: await this.#event(chat, {
          id: [row.ref, from, type, activity.id ?? activity.timestamp], kind, at: when(activity), actor: from, root: row.root, text: `[${sign}reaction ${showReaction(type)}]`, reply: target,
          subject: { type: 'message', id: target },
          message: { id: `re_${digest(target, from, type, kind, when(activity)).slice(0, 40)}`, type: 'reaction', parent_id: target },
          data: { target_message_id: target, emoji_type: type },
        }) });
      }
    }
    return items;
  }

  // A line about the chat rather than in it. In a private chat every line calls the
  // agent, so there it is only kept, unless it is meant to.
  async #notice(chat, { at, actor = null, text, call = false }) {
    const ref = `n${digest(chat.id, at, text).slice(0, 24)}`;
    this.store.save({ chat: chat.id, ref, sender: actor ?? this.account.id, at, type: 'notice', text, state: 'old' });
    if (chat.kind === 'p2p' && !call) return [];
    return [{ chat: chat.id, shown: [ref], event: await this.#event(chat, {
      id: ref, at, actor: actor ?? this.account.id, text, message: { id: messageId(chat.id, ref), type: 'notice' }, data: call ? null : { context_only: true },
    }) }];
  }

  async #changed(activity) {
    const chat = this.directory.chat(activity);
    if (!chat || chat.kind === 'p2p') return [];
    const event = String(activity.channelData?.eventType);
    const at = when(activity);
    const removed = activity.membersRemoved?.some(one => one.id?.toLowerCase() === this.account.id);
    if (removed || /^(channel|team|teamHard)Deleted$/.test(event)) { this.#left(chat, event.startsWith('channel')); return []; }
    const items = [];
    if (event === 'channelRenamed') items.push(...await this.#notice(chat, { at, actor: await this.directory.meet(chat, activity.from), text: `[renamed the channel to "${await this.directory.title(chat)}"]` }));
    if (activity.topicName !== undefined) {
      this.store.changeChat(chat.id, { name: clean(activity.topicName) });
      items.push(...await this.#notice(chat, { at, actor: await this.directory.meet(chat, activity.from), text: `[renamed the chat to "${clean(activity.topicName)}"]` }));
    }
    for (const [key, word] of [['membersAdded', 'joined'], ['membersRemoved', 'left']]) {
      const members = (activity[key] ?? []).filter(one => one.id?.toLowerCase() !== this.account.id);
      if (!members.length) continue;
      const people = [];
      for (const member of members.slice(0, 10)) people.push(await this.directory.meet(chat, member));
      this.directory.forgetMembers(chat);
      const names = [...people.map(id => this.directory.name(id)), ...(members.length > 10 ? [`${members.length - 10} more`] : [])];
      items.push(...await this.#notice(chat, { at, actor: people[0], text: `[${list(names)} ${word}]` }));
    }
    return items;
  }

  // The chat is no longer one of the bot's, and with a team go all its channels.
  #left(chat, alone = false) {
    if (chat.team && !alone) this.store.leaveTeam(chat.team);
    this.store.changeChat(chat.id, { left: 1 });
  }

  // The app itself was added somewhere, or removed. An "upgrade" is neither.
  async #installed(activity) {
    const chat = this.directory.chat(activity);
    const [what] = /^(add|remove)/.exec(activity.action) ?? [];
    if (!chat || !what) return [];
    const added = what === 'add';
    if (!added) this.#left(chat);
    if (chat.kind === 'p2p') return [];
    const by = await this.directory.meet(chat, activity.from);
    return this.#notice(chat, { at: when(activity), actor: by, text: added ? `[added this app to "${await this.directory.title(chat)}"]` : '[removed this app from here]' });
  }

  // The answer to a file that was offered. A file accepted is handed over here.
  async #consented(activity) {
    const chat = this.directory.chat(activity);
    const { action, context, uploadInfo } = activity.value ?? {};
    const offer = chat && this.files.offered(chat, context?.offer);
    if (!offer || this.#handing.has(offer.id)) return [];
    if (action !== 'accept') {
      this.files.close(offer);
      return this.#notice(chat, { at: when(activity), actor: chat.person, text: `[declined the file ${offer.name}]` });
    }
    // Others are not kept waiting meanwhile.
    this.#handing.add(offer.id);
    void this.#handOver(chat, offer, uploadInfo, activity.replyToId).then(problem => this.report({ type: 'handedOver', chat: chat.id, name: offer.name, problem, timestamp: new Date().toISOString() }))
      .catch(error => this.logger.warn('not_handed_over', { error })).finally(() => this.#handing.delete(offer.id));
    return [];
  }
  async #handOver(chat, offer, uploadInfo, card) {
    try { await this.files.deliver(offer, uploadInfo); } catch (error) { return describe(error); }
    this.files.close(offer);
    await this.#show(chat, offer, uploadInfo, card);
    return null;
  }
  async #handedOver(record) {
    const chat = this.store.chat(record.chat);
    const text = `[accepted the file ${record.name}${record.problem ? `, but it could not be handed over: ${record.problem}` : ''}]`;
    return this.#notice(chat, { at: when(record), actor: chat.person, text, call: Boolean(record.problem) });
  }
  // The card that asked becomes the file itself.
  async #show(chat, { name }, { contentUrl, uniqueId, fileType }, card) {
    const body = { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.teams.card.file.info', contentUrl, name, content: { uniqueId, fileType } }] };
    const url = `${chat.service}/v3/conversations/${encodeURIComponent(chat.native)}/activities`;
    if (card && await this.api.call('PUT', `${url}/${encodeURIComponent(card)}`, { body }).then(() => true, () => false)) return;
    await this.api.call('POST', url, { body }).catch(() => {});
  }

  // Core has the event: what it told is not told again.
  noted({ chat, shown = [] }) { for (const ref of shown) this.store.change(chat, ref, { state: 'shown' }); }
}
