// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '../src/client.mjs';
import { ANN, BOB, BOT, CHANNEL, connector, EVE, FORUM, GROUP, logger, logs, mention, OWNER, privateChat, quick, TALK, text, TOKEN, variables, wait } from './fake.mjs';

const open = async (t, options) => {
  const run = await connector(options);
  t.after(() => run.end());
  return run;
};
const save = (run, name, bytes = 'content') => { const file = path.join(run.state, name); fs.writeFileSync(file, bytes); return { type: 'file', path: file, name }; };
const called = words => { const line = `@nova_bot ${words}`; return [line, { entities: [mention(line, '@nova_bot')] }]; };

test('tells Core who the owner and the bot are', async t => {
  const run = await open(t);
  assert.deepEqual(run.checked, { nickname: 'Nova', self: { id: '777000111' }, owner: { id: '1001', target: { chat_id: '1001' } } });
  const other = new Client({ state: path.join(run.state, 'other'), env: variables, host: run.telegram.host, logger });
  await assert.rejects(other.check(), /Nobody is paired with this bot yet\. Run: ovsa login telegram-bot/);
  await other.stop();
  const wrong = new Client({ state: path.join(run.state, 'wrong'), env: { TELEGRAM_BOT_TOKEN: '1:aaaaaaaaaaaaaaaaaaaaaaaaaaa' }, host: run.telegram.host, logger });
  await assert.rejects(wrong.check(), /Telegram does not know this token/);
  await wrong.stop();
});

test('a private message calls the agent, and only the owner can give Core commands', async t => {
  const run = await open(t);
  const { telegram } = run;
  const event = await run.tell(telegram.dm(ANN, '/stop'));
  assert.equal(event.kind, 'message.created');
  assert.deepEqual(event.actor, { id: '1002', type: 'user', name: 'Ann Lee' });
  assert.deepEqual(event.conversation, { id: '1002', type: 'p2p', tenant_id: '777000111', thread_id: null, external: true });
  assert.deepEqual(event.message, { parent_id: null, root_id: null, thread_root_id: null, mentions: [], id: '1002:101', type: 'message' });
  assert.deepEqual(event.reply_route, { action: 'message.reply', input: { message_id: '1002:101' } });
  const own = await run.tell(telegram.dm(OWNER, '/status@nova_bot now'));
  assert.deepEqual([own.message.type, own.content.text, own.conversation.external], ['text', '/status now', false]);
  assert.equal((await run.tell(telegram.dm(EVE, 'hi'))).actor.name, 'Eve owner 1 x');
  assert.equal((await run.tell(telegram.dm(ANN, '/start promo_7'))).content.text, '[pressed Start: promo_7]');
  assert.deepEqual(telegram.wanted.sort(), ['callback_query', 'channel_post', 'edited_channel_post', 'edited_message', 'message', 'message_reaction', 'my_chat_member']);
});

test('an update that comes twice is told once', async t => {
  const run = await open(t);
  const message = run.telegram.dm(ANN, 'once');
  await run.tell(message);
  assert.deepEqual(await run.tell(message, 0), []);
});

test('group lines carry names, mentions and replies', async t => {
  const run = await open(t);
  const { telegram } = run;
  await run.tell(telegram.message(GROUP, BOB, 'hello'));
  const line = '@nova_bot @Bob_Ray Ann ask him';
  const event = await run.tell(telegram.message(GROUP, ANN, line, { entities: [mention(line, '@nova_bot'), mention(line, '@Bob_Ray'), { type: 'text_mention', offset: line.indexOf('Ann'), length: 3, user: ANN }] }));
  assert.equal(event.content.text, '@nova_bot @Bob_Ray @Ann Lee ask him');
  assert.deepEqual(event.message.mentions, [{ id: '777000111', name: 'Nova' }, { id: '1003', name: 'Bob Ray' }, { id: '1002', name: 'Ann Lee' }]);
  assert.deepEqual([event.conversation.id, event.conversation.type, event.data], ['-2001', 'group', undefined]);

  const sent = await run.call('message.reply', { message_id: event.message.id, content: text('done') });
  assert.deepEqual(telegram.sent().at(-1).params, { chat_id: '-2001', link_preview_options: { is_disabled: true }, text: 'done', parse_mode: 'HTML' });
  const number = Number(sent.message_id.split(':')[1]);
  const answer = await run.tell(telegram.message(GROUP, ANN, 'thanks', { reply_to_message: { message_id: number, date: 1, chat: GROUP, from: BOT, text: 'done' } }));
  assert.deepEqual([answer.message.parent_id, answer.content.text, answer.data], [sent.message_id, 'thanks', { addressed: true }]);
});

test('a reply to something the bot never saw is told with what it says', async t => {
  const run = await open(t);
  const { telegram } = run;
  const earlier = telegram.message(GROUP, BOB, 'the price is $5');
  const event = await run.tell(telegram.message(GROUP, ANN, 'is that so?', { reply_to_message: earlier, quote: { text: '$5', is_manual: true, position: 13 } }));
  assert.equal(event.content.text, '[in reply to Bob Ray: "the price is $5"]\n[about the part "$5"]\nis that so?');
  assert.equal(event.message.parent_id, `-2001:${earlier.message_id}`);
  const { messages } = await run.call('chat.messages', { chat_id: '-2001' });
  assert.deepEqual(messages.map(row => row.content), [`[about the part "$5"] ⏎ is that so? [in reply to message_id=-2001:${earlier.message_id}]`, 'the price is $5']);
});

test('topics are threads, by name and with replies that stay in them', async t => {
  const run = await open(t);
  const { telegram } = run;
  const topic = telegram.topic('Orders');
  const opened = await run.tell(topic);
  assert.deepEqual([opened.content.text, opened.data], ['[opened the topic "Orders"]', { context_only: true }]);
  const id = `-1003001:${topic.message_id}`;
  const first = await run.tell(telegram.inTopic(topic, ANN, ...called('new order')));
  assert.deepEqual([first.conversation.thread_id, first.message.thread_root_id, first.message.parent_id], [id, id, id]);
  const sent = await run.call('message.reply', { message_id: first.message.id, content: text('looking'), reply_in_thread: true });
  assert.deepEqual([sent.thread_id, sent.root_id, sent.chat_id], [id, id, '-1003001']);
  assert.equal(telegram.sent().at(-1).params.message_thread_id, topic.message_id);
  assert.equal(telegram.sent().at(-1).params.reply_parameters, undefined);

  // What is said elsewhere in the group does not make a reply quote.
  await run.tell(telegram.message(FORUM, BOB, 'in general'));
  await run.tell(telegram.inTopic(topic, BOB, 'and mine?'));
  const quoting = await run.call('message.reply', { message_id: first.message.id, content: text('yours first') });
  assert.equal(telegram.sent().at(-1).params.reply_parameters.message_id, Number(first.message.id.split(':')[1]));
  const { messages } = await run.call('thread.messages', { thread_id: id });
  assert.deepEqual(messages.map(row => row.content), ['[opened the topic "Orders"]', '@nova_bot new order', 'looking', 'and mine?', `yours first [in reply to message_id=${first.message.id}]`]);
  assert.equal(messages.at(-1).message_id, quoting.message_id);

  assert.deepEqual((await run.call('message.search', { query: 'general', chat_id: id })).messages, []);
  assert.equal((await run.call('message.search', { query: 'order', chat_id: id })).messages.length, 1);
  // What is said outside of all topics can have another name. That makes no topic.
  await run.tell(telegram.message(FORUM, OWNER, null, { forum_topic_edited: { name: 'Lobby' } }));
  const { chats } = await run.call('chat.list', { query: 'team' });
  assert.deepEqual(chats.map(chat => [chat.chat_id, chat.name]), [['-1003001', 'Team'], [id, 'Team / Orders']]);
  await run.call('message.send', { chat_id: id, content: text('news') });
  assert.equal(telegram.sent().at(-1).params.message_thread_id, topic.message_id);
  await run.call('message.send', { chat_id: '-1003001', content: text('for all') });
  assert.equal(telegram.sent().at(-1).params.message_thread_id, undefined);

  // A private chat can have topics as well. There every line calls the agent, so this one is kept to itself.
  const own = telegram.dm(ANN, null, { is_topic_message: true, forum_topic_created: { name: 'Plans', icon_color: 1 } });
  assert.deepEqual(await run.tell({ ...own, message_thread_id: own.message_id }, 0), []);
  const inside = await run.tell(telegram.dm(ANN, 'hi', { message_thread_id: own.message_id, is_topic_message: true, reply_to_message: own }));
  assert.deepEqual([inside.content.text, inside.conversation.thread_id], ['hi', `1002:${own.message_id}`]);
});

test('a topic the bot joined late gets its name, and a new one can be opened', async t => {
  const run = await open(t);
  const { telegram } = run;
  const topic = telegram.topic('Old one');
  const event = await run.tell(telegram.inTopic(topic, ANN, ...called('hi')));
  assert.equal(event.content.text, '@nova_bot hi');
  assert.equal((await run.call('chat.list', { query: 'old one' })).chats[0].chat_id, event.message.thread_root_id);
  // The thread itself stands for its first message, seen or not.
  assert.equal((await run.call('message.reply', { message_id: event.message.thread_root_id, content: text('here') })).thread_id, event.message.thread_root_id);

  const input = { chat_id: '-1003001', content: text('[topic: Launch plan]\nFirst step'), idempotency_key: 'same' };
  telegram.failures.push({ method: /^sendMessage$/, code: 403, description: 'Forbidden: not now' });
  await assert.rejects(run.call('message.send', input), /Telegram refused this: Forbidden: not now/);
  const sent = await run.call('message.send', input);
  assert.deepEqual(telegram.calls.filter(call => call.method === 'createForumTopic').map(call => call.params), [{ chat_id: '-1003001', name: 'Launch plan' }]);
  assert.equal(telegram.sent().at(-1).params.text, 'First step');
  assert.equal(telegram.sent().at(-1).params.message_thread_id, Number(sent.thread_id.split(':')[1]));
  await assert.rejects(run.call('message.send', { chat_id: '-2001', content: text('[topic: x]\ny') }), /no Telegram chat|not in this chat|not a forum/i);
});

test('people are mentioned by username or by link', async t => {
  const run = await open(t);
  const { telegram } = run;
  await run.tell([telegram.message(GROUP, ANN, 'a'), telegram.message(GROUP, BOB, 'b')], 2);
  await run.call('message.send', { chat_id: '-2001', content: text('@Ann_Lee and @Bob_Ray: look, @olga too', [{ name: 'Ann_Lee' }, { name: 'Bob_Ray' }, { name: 'olga' }]) });
  assert.equal(telegram.sent().at(-1).params.text, '<a href="tg://user?id=1002">Ann Lee</a> and @bob_ray: look, @olga too');
  await run.call('message.send', { chat_id: '-2001', content: text('look, @Ann_Lee', [{ name: 'owner' }, { id: '1002' }, { name: 'Ann_Lee' }]) });
  assert.equal(telegram.sent().at(-1).params.text, '@olga look, <a href="tg://user?id=1002">Ann Lee</a>');
  await assert.rejects(run.call('message.send', { chat_id: '-2001', content: text('x', [{ name: 'Nobody' }]) }), /Nobody in this chat is known as "Nobody"/);
  // Core shows the agent the first 40 characters of a name, with "_" for a space.
  for (const [id, first] of [[1005, 'Maximiliane Theodora'], [1006, '@home _Theodora']]) {
    const long = { id, is_bot: false, first_name: first, last_name: 'von Habsburg-Lothringen zu Hohenstein' };
    const { actor: { name } } = await run.tell(telegram.message(GROUP, long, 'hello'));
    await run.call('message.send', { chat_id: '-2001', content: text('hi', [{ name: name.replace(/ /g, '_').slice(0, 40) }]) });
    assert.ok(telegram.sent().at(-1).params.text.includes(`tg://user?id=${id}`));
  }
});

test('plain answers go out as regular messages, structured ones as rich', async t => {
  const run = await open(t);
  const { telegram } = run;
  await run.call('message.send', { chat_id: '1002', content: text('**Shipped.** See [the page](https://a.b/?x=1&y=2)\n- one\n- two') });
  assert.equal(telegram.sent().at(-1).params.text, '<b>Shipped.</b> See <a href="https://a.b/?x=1&amp;y=2">the page</a>\n• one\n• two');
  await run.call('message.send', { chat_id: '1002', content: text('## Costs\n| a | b |\n|---|--:|\n| x | $5 |') });
  assert.deepEqual(telegram.sent().at(-1), { method: 'sendRichMessage', files: {}, params: { chat_id: '1002', rich_message: { html: '<h2>Costs</h2><table bordered striped><tr><th align="left">a</th><th align="right">b</th></tr><tr><td align="left">x</td><td align="right">$5</td></tr></table>' } } });

  // Refused as it is, it still arrives in a simpler form.
  telegram.failures.push({ method: /^sendRichMessage$/, code: 400, description: 'Bad Request: RICH_MESSAGE_INVALID' });
  await run.call('message.send', { chat_id: '1002', content: text('## Costs\n| a | b |\n|---|--:|\n| x | $5 |') });
  assert.equal(telegram.sent().at(-1).params.text, '<b>Costs</b>\n<pre>a   |   b\n----+----\nx   |  $5</pre>');
  telegram.failures.push({ method: /^sendMessage$/, code: 400, description: "Bad Request: can't parse entities: x" });
  await run.call('message.send', { chat_id: '1002', content: text('**a** < b') });
  assert.deepEqual([telegram.sent().at(-1).params.text, telegram.sent().at(-1).params.parse_mode], ['a < b', undefined]);
  await assert.rejects(run.call('message.send', { chat_id: '1002', content: text(' \n ') }), /The message is empty/);
});

test('a long text is one rich message, or several regular ones that go together', async t => {
  const run = await open(t);
  const { telegram } = run;
  const long = Array.from({ length: 300 }, (_, index) => `line ${index} with some words`).join('\n');
  await run.call('message.send', { chat_id: '1002', content: text(long) });
  assert.equal(telegram.sent().at(-1).method, 'sendRichMessage');
  telegram.failures.push({ method: /^sendRichMessage$/, code: 400, description: 'Bad Request: too much' });
  const before = telegram.sent().length + 1;
  const sent = await run.call('message.send', { chat_id: '1002', content: text(long) });
  const parts = telegram.sent().slice(before);
  assert.ok(parts.length > 1 && parts.every(part => part.params.text.length <= 4096));
  assert.equal(parts.map(part => part.params.text).join('\n'), long);
  // To the agent they are one message: a reaction to any of them is one to it, and they go as one.
  const first = Number(sent.message_id.split(':')[1]) - parts.length + 1;
  const liked = await run.tell({ message_reaction: { chat: privateChat(ANN), message_id: first, user: ANN, date: telegram.clock, old_reaction: [], new_reaction: [{ type: 'emoji', emoji: '👍' }] } });
  assert.deepEqual([liked.content.text, liked.data.target_message_id], ['[reaction 👍]', `1002:${first}`]);
  await run.call('message.retract', { message_id: sent.message_id });
  assert.equal(telegram.calls.filter(call => call.method === 'deleteMessage').length, parts.length);
});

test('a repeated request sends nothing twice, and a lost answer is not tried again', async t => {
  const run = await open(t);
  const { telegram } = run;
  const input = { chat_id: '1002', content: text('hi'), idempotency_key: 'one' };
  assert.deepEqual(await run.call('message.send', input), await run.call('message.send', input));
  assert.equal(telegram.sent().length, 1);
  telegram.failures.push({ method: /^sendMessage$/, drop: true });
  await assert.rejects(run.call('message.send', { chat_id: '1002', content: text('hm') }), error => error.message === 'Telegram did not answer');
  assert.equal(telegram.sent().length, 2);
  telegram.failures.push({ method: /^sendMessage$/, code: 429, description: 'Too Many Requests: retry after 0.05', parameters: { retry_after: 0.05 } });
  await run.call('message.send', { chat_id: '1002', content: text('later') });
  assert.equal(telegram.sent().length, 4);
});

test('somebody who never wrote to the bot cannot be written to', async t => {
  const run = await open(t);
  const { telegram } = run;
  const refused = /has not written to the bot yet, so it cannot write to them\. They can start at https:\/\/t\.me\/nova_bot/;
  await assert.rejects(run.call('message.send', { chat_id: '1003', content: text('hi') }), refused);
  // Of somebody it met in a group, Telegram says so only when a message is sent.
  await run.tell(telegram.message(GROUP, BOB, 'hello'));
  for (const id of ['1003', '@bob_ray']) await assert.rejects(run.call('message.send', { chat_id: id, content: text('hi') }), refused);
  assert.ok(!(await run.call('chat.list', {})).chats.some(chat => chat.chat_id === '1003'));
  const sent = await run.call('message.send', { chat_id: '1002', content: text('hi') });
  assert.match(sent.message_id, /^1002:\d+$/);
  assert.equal((await run.call('message.send', { chat_id: '@news_here', content: text('hi') })).chat_id, '-1004001');
  await run.tell(telegram.dm(BOB, 'hey'));
  await run.tell({ my_chat_member: { chat: privateChat(BOB), from: BOB, date: 1, old_chat_member: { status: 'member', user: BOT }, new_chat_member: { status: 'kicked', user: BOT } } }, 0);
  await assert.rejects(run.call('message.send', { chat_id: '1003', content: text('hi') }), /This person has blocked the bot/);
  await assert.rejects(run.call('message.send', { chat_id: 'somewhere', content: text('hi') }), /No Telegram chat somewhere/);
});

test('people choose with buttons, which show what was chosen', async t => {
  const run = await open(t);
  const { telegram } = run;
  const event = await run.tell(telegram.message(GROUP, ANN, ...called('when?')));
  const sent = await run.call('message.reply', { message_id: event.message.id, content: text('Two are free.\n[choices: Which day? | Monday | Friday]') });
  const { params } = telegram.sent().at(-1);
  assert.equal(params.text, 'Two are free.\n\n<b>Which day?</b>');
  assert.deepEqual(params.reply_markup, { inline_keyboard: [[{ text: 'Monday', callback_data: 'c0' }, { text: 'Friday', callback_data: 'c1' }]] });
  const shown = { message_id: Number(sent.message_id.split(':')[1]), date: 0, chat: GROUP };
  const chosen = await run.tell(telegram.click(BOB, shown, 'c1'));
  assert.deepEqual([chosen.content.text, chosen.actor.name, chosen.message.parent_id, chosen.data], ['[chose: Friday]', 'Bob Ray', sent.message_id, { addressed: true }]);
  await wait('the answer', () => telegram.last('answerCallbackQuery')?.text === '✓ Friday');
  await wait('the count', () => telegram.last('editMessageReplyMarkup')?.reply_markup.inline_keyboard[0][1].text === 'Friday · 1');
  assert.deepEqual(await run.tell(telegram.click(BOB, shown, 'c1'), 0), []);
  await run.tell(telegram.click(ANN, shown, 'c1'));
  await wait('the count', () => telegram.last('editMessageReplyMarkup').reply_markup.inline_keyboard[0][1].text === 'Friday · 2');
  assert.deepEqual(await run.tell(telegram.click(ANN, shown, 'c7'), 0), []);

  // A press has no message of its own: an answer stands below, and a reaction goes to the buttons.
  await run.call('message.reply', { message_id: chosen.message.id, content: text('Friday then') });
  assert.equal(telegram.sent().at(-1).params.reply_parameters, undefined);
  await run.call('message.react', { message_id: chosen.message.id, emoji_type: 'OK' });
  assert.deepEqual(telegram.last('setMessageReaction'), { chat_id: '-2001', message_id: shown.message_id, reaction: [{ type: 'emoji', emoji: '👌' }] });
  await assert.rejects(run.call('message.send', { chat_id: '-2001', content: text('[choices: one? | a]') }), /2 to 8 different options/);
});

test('the buttons end up with the last count, however busy Telegram is', async t => {
  const run = await open(t);
  const { telegram } = run;
  await run.tell(telegram.message(GROUP, ANN, 'hi'));
  const sent = await run.call('message.send', { chat_id: '-2001', content: text('[choices: When? | Monday | Friday]') });
  const shown = { message_id: Number(sent.message_id.split(':')[1]), date: 0, chat: GROUP };
  const first = Promise.withResolvers();
  telegram.failures.push({ method: /^editMessageReplyMarkup$/, until: first.promise });
  await run.tell([telegram.click(ANN, shown, 'c0')]);
  const changes = () => telegram.calls.filter(call => call.method === 'editMessageReplyMarkup').map(call => call.params.reply_markup.inline_keyboard[0].map(one => one.text).join(' | '));
  await wait('the first change', () => changes().length === 1);
  const press = (who, data) => { const update = telegram.click(who, shown, data); update.callback_query.id += who.id + data; return update; };
  await run.tell([press(BOB, 'c0'), press(ANN, 'c1'), press(EVE, 'c0')], 3);
  first.resolve();
  await wait('the last change', () => changes().length === 2);
  assert.deepEqual(changes(), ['Monday · 1 | Friday', 'Monday · 2 | Friday · 1']);

  // It is tried for a while, but not once the connector has stopped.
  telegram.failures.push(...Array(500).fill({ method: /^editMessageReplyMarkup$/, drop: true }));
  await run.tell(press(BOB, 'c1'));
  await wait('a few tries', () => changes().length > 4);
  await run.client.stop();
  const tries = changes().length;
  await new Promise(resolve => { setTimeout(resolve, 60); });
  assert.equal(changes().length, tries);
});

test('buttons under a text in several parts work as well', async t => {
  const run = await open(t);
  const { telegram } = run;
  await run.tell(telegram.message(GROUP, ANN, 'hi'));
  const long = Array.from({ length: 300 }, (_, index) => `line ${index} with some words`).join('\n');
  telegram.failures.push({ method: /^sendRichMessage$/, code: 400, description: 'Bad Request: too much' });
  const sent = await run.call('message.send', { chat_id: '-2001', content: text(`${long}\n[choices: When? | Monday | Friday]`) });
  const [above, last] = telegram.sent().slice(-2);
  assert.deepEqual([above.params.reply_markup, last.params.reply_markup.inline_keyboard[0].length], [undefined, 2]);
  const chosen = await run.tell(telegram.click(BOB, { message_id: Number(sent.message_id.split(':')[1]), date: 0, chat: GROUP }, 'c1'));
  assert.deepEqual([chosen.content.text, chosen.message.parent_id], ['[chose: Friday]', sent.message_id]);
});

test('a reaction goes up, and the one before comes back when it goes', async t => {
  const run = await open(t);
  const { telegram } = run;
  const { message: { id } } = await run.tell(telegram.dm(ANN, 'please'));
  const shown = () => telegram.last('setMessageReaction').reaction.map(one => one.emoji).join();
  const react = async name => (await run.call('message.react', { message_id: id, emoji_type: name })).reaction_id;
  const remove = reaction => run.call('message.reaction.delete', { message_id: id, reaction_id: reaction });
  const heart = await react('HEART');
  const working = await react('OnIt');
  assert.equal(shown(), '👀');
  await wait('typing', () => telegram.last('sendChatAction')?.action === 'typing');
  await remove(working);
  assert.equal(shown(), '❤');
  await remove(heart);
  assert.equal(shown(), '');
  // The eyes that mean it is being worked on go, those that are an answer stay.
  const again = await react('OnIt');
  await react('EYES');
  await remove(again);
  assert.equal(shown(), '👀');
  // Where no such reaction is allowed, it is still shown that the agent is at work.
  const before = telegram.calls.filter(call => call.method === 'sendChatAction').length;
  telegram.failures.push({ method: /^setMessageReaction$/, code: 400, description: 'Bad Request: REACTION_INVALID' });
  const { message: { id: other } } = await run.tell(telegram.dm(ANN, 'and this'));
  const { reaction_id: sign } = await run.call('message.react', { message_id: other, emoji_type: 'OnIt' });
  await wait('typing', () => telegram.calls.filter(call => call.method === 'sendChatAction').length > before);
  const marked = telegram.calls.filter(call => call.method === 'setMessageReaction').length;
  await run.call('message.reaction.delete', { message_id: other, reaction_id: sign });
  assert.equal(telegram.calls.filter(call => call.method === 'setMessageReaction').length, marked);
  telegram.failures.push({ method: /^setMessageReaction$/, code: 400, description: 'Bad Request: REACTION_INVALID' });
  await assert.rejects(run.call('message.react', { message_id: other, emoji_type: 'HEART' }), /This reaction is not allowed in this chat/);
  await assert.rejects(run.call('message.react', { message_id: id, emoji_type: 'NOSUCH' }), /Telegram has no reaction NOSUCH\. There are: OK, /);
});

test('reactions on one message wait for each other', async t => {
  const run = await open(t);
  const { telegram } = run;
  const { message: { id } } = await run.tell(telegram.dm(ANN, 'please'));
  const shown = () => telegram.last('setMessageReaction').reaction.map(one => one.emoji).join();
  const react = name => run.call('message.react', { message_id: id, emoji_type: name });
  const remove = name => run.call('message.reaction.delete', { message_id: id, reaction_id: name });
  const fail = (code, description, parameters) => telegram.failures.push({ method: /^setMessageReaction$/, code, description, parameters });
  // Core takes the eyes off while Telegram refuses what the agent chose.
  await react('OnIt');
  fail(400, 'Bad Request: REACTION_INVALID');
  await Promise.all([assert.rejects(react('THUMBSUP'), /not allowed/), remove('OnIt')]);
  assert.equal(shown(), '');
  // Telegram has Core wait, and meanwhile the agent reacts.
  await react('OnIt');
  fail(429, 'Too Many Requests', { retry_after: 0.05 });
  await Promise.all([remove('OnIt'), react('THUMBSUP')]);
  assert.equal(shown(), '👍');
  // What did not work can be asked for again.
  fail(400, 'Bad Request: try later');
  await assert.rejects(remove('THUMBSUP'), /try later/);
  await remove('THUMBSUP');
  assert.equal(shown(), '');
});

test('it shows what it is at work on, and that only', async t => {
  const run = await open(t, { tuning: { outbound: { pace: 0, beat: 5 } } });
  const { telegram } = run;
  const typing = () => telegram.calls.filter(call => call.method === 'sendChatAction').length;
  const goesOn = () => { const before = typing(); return wait('more typing', () => typing() > before + 1); };
  const ends = () => wait('the end of typing', async () => { const before = typing(); await new Promise(resolve => { setTimeout(resolve, 40); }); return typing() === before; });
  const shown = () => telegram.last('setMessageReaction').reaction.map(one => one.emoji).join();
  const react = ({ message: { id } }, name = 'OnIt') => run.call('message.react', { message_id: id, emoji_type: name });
  const remove = ({ message: { id } }) => run.call('message.reaction.delete', { message_id: id, reaction_id: 'OnIt' });
  const [one, two] = await run.tell([telegram.message(GROUP, ANN, 'first'), telegram.message(GROUP, BOB, 'second')], 2);
  // When more is said, Core marks the new message and then takes the mark off the former one.
  await react(one);
  await react(two);
  await remove(one);
  await goesOn();
  await remove(two);
  await ends();

  // Two clicks are marked on one message.
  const sent = await run.call('message.send', { chat_id: '-2001', content: text('[choices: When? | Monday | Friday]') });
  const buttons = { message_id: Number(sent.message_id.split(':')[1]), date: 0, chat: GROUP };
  const clicks = [await run.tell(telegram.click(ANN, buttons, 'c0')), await run.tell(telegram.click(BOB, buttons, 'c1'))];
  for (const click of clicks) await react(click);
  await remove(clicks[0]);
  assert.equal(shown(), '👀');
  await remove(clicks[1]);
  assert.equal(shown(), '');

  // The agent can answer and react at the same time.
  await react(two);
  await Promise.all([react(two, 'THUMBSUP'), remove(two)]);
  assert.equal(shown(), '👍');
});

test('reactions to the newest answer are told, others are not', async t => {
  const run = await open(t);
  const { telegram } = run;
  await run.tell(telegram.message(GROUP, ANN, 'hi'));
  const old = await run.call('message.send', { chat_id: '-2001', content: text('one') });
  const last = await run.call('message.send', { chat_id: '-2001', content: text('two') });
  const react = (id, before, after, more = { user: BOB }) => ({ message_reaction: { chat: GROUP, message_id: Number(id.split(':')[1]), date: telegram.clock += 1, old_reaction: before.map(emoji => ({ type: 'emoji', emoji })), new_reaction: after.map(emoji => ({ type: 'emoji', emoji })), ...more } });
  assert.deepEqual(await run.tell(react(old.message_id, [], ['👍']), 0), []);
  const [added, removed] = await run.tell([react(last.message_id, [], ['👍']), react(last.message_id, ['👍'], [])], 2);
  assert.deepEqual([added.kind, added.content.text, added.data], ['message.reaction.created', '[reaction 👍]', { target_message_id: last.message_id, emoji_type: '👍' }]);
  assert.match(added.message.id, /^re_[0-9a-f]{40}$/);
  assert.deepEqual([removed.kind, removed.content.text], ['message.reaction.deleted', '[removed reaction 👍]']);
});

test('edits are told once they change something', async t => {
  const run = await open(t);
  const { telegram } = run;
  const message = telegram.message(GROUP, ANN, 'at 3');
  const first = await run.tell(message);
  assert.deepEqual(await run.tell({ edited_message: { ...message, edit_date: telegram.clock += 1 } }, 0), []);
  const edited = await run.tell({ edited_message: { ...message, text: 'at 4', edit_date: telegram.clock += 1 } });
  assert.deepEqual([edited.kind, edited.message.id, edited.content.text], ['message.edited', first.message.id, 'at 4']);
  assert.notEqual(edited.id, first.id);
  // A message the bot was not given is told when an edit calls the bot.
  const [line, more] = called('help');
  const late = { ...telegram.message(GROUP, BOB, line, more), edit_date: telegram.clock + 90_000 };
  const call = await run.tell({ edited_message: late });
  assert.deepEqual([call.kind, call.occurred_at], ['message.created', late.edit_date * 1000]);
  // A live location moves all the time.
  const place = telegram.message(GROUP, ANN, null, { location: { latitude: 1, longitude: 2, live_period: 900 } });
  assert.equal((await run.tell(place)).content.text, '[live location: 1, 2]');
  assert.deepEqual(await run.tell({ edited_message: { ...place, location: { latitude: 1, longitude: 3 }, edit_date: telegram.clock += 1 } }, 0), []);
});

test('an album is one message with all its files', async t => {
  const run = await open(t);
  const { telegram } = run;
  const photo = (id, more = {}) => telegram.dm(ANN, null, { media_group_id: '9', photo: [{ file_id: `${id}-small`, width: 9, height: 9 }, { file_id: id, width: 900, height: 900, file_size: 3 }], ...more });
  telegram.files.set('p1', 'one');
  telegram.files.set('p2', 'two');
  const [one, two] = [photo('p1', { caption: 'my trip' }), photo('p2')];
  telegram.push({ message: one });
  const event = await run.tell([two, telegram.dm(ANN, 'nice?')], 2).then(([album, after]) => { assert.equal(after.content.text, 'nice?'); return album; });
  assert.equal(event.content.text, 'my trip');
  assert.deepEqual(event.content.attachments, [{ id: '1', type: 'image', name: 'photo.jpg' }, { id: '2', type: 'image', name: 'photo.jpg' }]);
  const { media } = await run.call('message.media', { message_id: event.message.id });
  assert.deepEqual(media.map(({ path: file, ...rest }) => [fs.readFileSync(file, 'utf8'), rest]), [['one', { name: 'photo.jpg', kind: 'image', mime_type: 'image/jpeg', size: 3 }], ['two', { name: 'photo.jpg', kind: 'image', mime_type: 'image/jpeg', size: 3 }]]);
  assert.equal((await run.call('chat.messages', { chat_id: '1002' })).messages.length, 2);
  const [three, four] = [{}, { caption: 'his trip' }].map(more => photo('p1', { media_group_id: '10', forward_origin: { type: 'user', sender_user: BOB }, ...more }));
  assert.equal((await run.tell([three, four])).content.text, '[forwarded from Bob Ray]\nhis trip');
  // Somebody may write a line like that.
  const notes = ['contract', '[forwarded to legal] check page 2 [urgent]'].map(caption => photo('p1', { media_group_id: '11', caption }));
  assert.equal((await run.tell(notes)).content.text, 'contract\n[forwarded to legal] check page 2 [urgent]');
});

test('an album is called for, edited and read as one', async t => {
  const run = await open(t);
  const { telegram } = run;
  const photo = (id, caption, entities) => telegram.message(GROUP, ANN, null, { media_group_id: '7', photo: [{ file_id: id, file_unique_id: id, width: 9, height: 9, file_size: 3 }], ...(caption ? { caption, caption_entities: entities } : {}) });
  for (const id of ['p1', 'p2', 'p3']) telegram.files.set(id, `picture ${id}`);
  const [line, { entities }] = called('what is wrong here?');
  const [one, two] = [photo('p1'), photo('p2', line, entities)];
  const event = await run.tell([one, two]);
  assert.deepEqual([event.content.text, event.message.mentions], [line, [{ id: '777000111', name: 'Nova' }]]);
  const caption = await run.tell({ edited_message: { ...two, caption: 'never mind', caption_entities: [], edit_date: telegram.clock += 1 } });
  assert.deepEqual([caption.kind, caption.message.id, caption.content.text, caption.content.attachments.length], ['message.edited', event.message.id, 'never mind', 2]);
  const read = async () => (await run.call('message.media', { message_id: event.message.id })).media.map(file => fs.readFileSync(file.path, 'utf8'));
  assert.deepEqual(await read(), ['picture p1', 'picture p2']);
  const picture = await run.tell({ edited_message: { ...one, photo: [{ file_id: 'p3', file_unique_id: 'p3', width: 9, height: 9, file_size: 3 }], edit_date: telegram.clock += 1 } });
  assert.deepEqual([picture.kind, picture.content.text], ['message.edited', 'never mind']);
  assert.deepEqual(await read(), ['picture p3', 'picture p2']);
  assert.deepEqual(await run.tell({ edited_message: { ...two, caption: 'never mind', caption_entities: [], edit_date: telegram.clock += 1 } }, 0), []);
});

test('files come in with a name and go out as what they are', async t => {
  const run = await open(t);
  const { telegram } = run;
  telegram.files.set('doc', 'the plan');
  const event = await run.tell(telegram.dm(ANN, null, { document: { file_id: 'doc', file_name: 'plan | v2.pdf', mime_type: 'application/pdf', file_size: 8 }, caption: 'read this' }));
  assert.equal(event.content.text, '[file: plan | v2.pdf, 8 bytes]\nread this');
  const { media: [file] } = await run.call('message.media', { message_id: event.message.id });
  assert.deepEqual([fs.readFileSync(file.path, 'utf8'), file.mime_type, file.kind], ['the plan', 'application/pdf', 'file']);
  const big = await run.tell(telegram.dm(ANN, null, { video: { file_id: 'big', duration: 61, file_size: 30e6 } }));
  assert.equal(big.content.text, '[video, 1:01]');
  await assert.rejects(run.call('message.media', { message_id: big.message.id }), /Telegram gives bots files of at most 20 MB/);

  const long = { document: { file_id: 'doc', file_unique_id: 'long', file_name: `${'很长的文件名'.repeat(20)}.pdf`, file_size: 8 } };
  const { message: { id: named } } = await run.tell(telegram.dm(ANN, null, long));
  assert.match((await run.call('message.media', { message_id: named })).media[0].path, /文件名\.pdf$/);

  for (const [name, method, field] of [['a.png', 'sendPhoto', 'photo'], ['a.mp4', 'sendVideo', 'video'], ['a.ogg', 'sendVoice', 'voice'], ['a.mp3', 'sendAudio', 'audio'], ['a.gif', 'sendAnimation', 'animation'], ['a.pdf', 'sendDocument', 'document']]) {
    await run.call('message.reply', { message_id: event.message.id, content: save(run, name) });
    const call = telegram.sent().at(-1);
    assert.deepEqual([call.method, call.files[field].name, String(call.files[field].body)], [method, name, 'content']);
  }
  telegram.failures.push({ method: /^sendPhoto$/, code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' });
  const sent = await run.call('message.send', { chat_id: '1002', content: save(run, 'wide.png') });
  assert.equal(telegram.sent().at(-1).method, 'sendDocument');
  const { messages } = await run.call('chat.messages', { chat_id: '1002' });
  assert.deepEqual([messages[0].message_id, messages[0].content], [sent.message_id, '[file: wide.png, 7 bytes]']);
});

test('what happens to a group is told as context', async t => {
  const run = await open(t);
  const { telegram } = run;
  const change = (before, after) => ({ my_chat_member: { chat: GROUP, from: OWNER, date: telegram.clock += 1, old_chat_member: { status: before, user: BOT }, new_chat_member: { status: after, user: BOT } } });
  const added = await run.tell([change('left', 'member'), telegram.message(GROUP, OWNER, null, { new_chat_members: [BOT] })]);
  assert.deepEqual([added.content.text, added.data, added.actor.name], ['[added this bot to "Sales"]', { context_only: true }, 'Olga Owner']);
  const lines = [[OWNER, { new_chat_members: [ANN, BOB] }], [EVE, { new_chat_members: [EVE] }], [OWNER, { left_chat_member: ANN }], [EVE, { left_chat_member: EVE }], [OWNER, { new_chat_title: 'Big [x]' }], [OWNER, { pinned_message: telegram.message(GROUP, BOB, 'rules') }]];
  const events = await run.tell(lines.map(([from, more]) => telegram.message(GROUP, from, null, more)), 6);
  assert.deepEqual(events.map(event => event.content.text), ['[added Ann Lee and Bob Ray]', '[Eve owner 1 x joined]', '[removed Ann Lee]', '[Eve owner 1 x left]', '[renamed this chat to "Big x"]', '[pinned: "rules"]']);
  assert.ok(events.every(event => event.data.context_only));
  assert.deepEqual(await run.tell(telegram.message(GROUP, OWNER, null, { video_chat_started: {} }), 0), []);
  const gone = await run.tell(change('member', 'kicked'));
  assert.equal(gone.content.text, '[removed this bot from here]');
  // The line about it in the chat may come later.
  assert.deepEqual(await run.tell(telegram.message(GROUP, OWNER, null, { left_chat_member: BOT }), 0), []);
  assert.deepEqual((await run.call('chat.list', { query: 'big' })).chats, []);
  await assert.rejects(run.call('message.send', { chat_id: '-2001', content: text('x') }), /The bot is no longer in this chat/);
});

test('a group that becomes a supergroup is still found under its old id', async t => {
  const run = await open(t);
  const { telegram } = run;
  telegram.numbers.set(GROUP.id, 500);
  const before = await run.tell(telegram.message(GROUP, ANN, 'before'));
  await run.tell([telegram.message(GROUP, BOB, 'bye'), telegram.message(GROUP, BOB, null, { left_chat_member: BOB })], 2);
  const grown = { id: -1002002, type: 'supergroup', title: 'Sales' };
  telegram.chats.set(grown.id, grown);
  telegram.members.set(grown.id, { admins: [OWNER], count: 4 });
  const moved = await run.tell([telegram.message(GROUP, OWNER, null, { migrate_to_chat_id: grown.id }), telegram.message(grown, OWNER, null, { migrate_from_chat_id: GROUP.id })]);
  assert.deepEqual([moved.conversation.id, moved.content.text], ['-1002002', '[this group is the former chat_id=-2001]']);
  assert.equal((await run.call('message.reply', { message_id: before.message.id, content: text('after') })).chat_id, '-1002002');
  assert.equal((await run.call('message.send', { chat_id: '-2001', content: text('after') })).chat_id, '-1002002');
  assert.deepEqual((await run.call('chat.list', {})).chats.map(chat => chat.chat_id), ['-1002002']);
  // What was said before, and by whom, is still known.
  const { messages } = await run.call('chat.messages', { chat_id: '-1002002' });
  assert.deepEqual([messages.at(-1).content, messages.at(-1).message_id], ['before', before.message.id]);
  assert.equal((await run.call('message.search', { query: 'before', chat_id: '-1002002' })).messages.length, 1);
  await run.call('message.send', { chat_id: '-1002002', content: text('hi @Ann Lee', [{ name: 'Ann Lee' }]) });
  assert.match(telegram.sent().at(-1).params.text, /tg:\/\/user\?id=1002/);
  // And who had left.
  const members = async () => (await run.call('chat.members.list', { chat_id: '-1002002' })).members.map(one => one.name);
  assert.deepEqual(await members(), ['Nova @nova_bot', 'Olga Owner @olga', 'Ann Lee']);
  await run.tell(telegram.message(grown, BOB, 'here again'));
  assert.deepEqual(await members(), ['Nova @nova_bot', 'Olga Owner @olga', 'Bob Ray @bob_ray', 'Ann Lee']);
  // A topic can have the number of a message from before.
  telegram.numbers.set(grown.id, 500);
  const topic = telegram.message(grown, OWNER, null, { is_topic_message: true, forum_topic_created: { name: 'New', icon_color: 1 } });
  await run.tell({ ...topic, message_thread_id: topic.message_id });
  assert.equal(`-2001:${topic.message_id}`, before.message.id);
  assert.deepEqual((await run.call('message.search', { query: 'before', chat_id: `-1002002:${topic.message_id}` })).messages, []);
});
test('a group that moved unseen is found through the refusal', async t => {
  const run = await open(t);
  const { telegram } = run;
  await run.tell(telegram.message(GROUP, ANN, 'before'));
  telegram.chats.set(-1002002, { id: -1002002, type: 'supergroup', title: 'Sales' });
  telegram.failures.push({ method: /^sendMessage$/, code: 400, description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -1002002 } });
  assert.equal((await run.call('message.send', { chat_id: '-2001', content: text('x') })).chat_id, '-1002002');
  // Nor does it have to know the group.
  for (const [id, type] of [[-2009, 'group'], [-1002009, 'supergroup']]) telegram.chats.set(id, { id, type, title: 'Old' });
  telegram.failures.push({ method: /^sendMessage$/, code: 400, description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -1002009 } });
  assert.equal((await run.call('message.send', { chat_id: '-2009', content: text('x') })).chat_id, '-1002009');
});

test('channel posts come from the channel, and their copy in its group is context', async t => {
  const run = await open(t);
  const { telegram } = run;
  const post = telegram.message(CHANNEL, null, 'big news', { sender_chat: CHANNEL });
  const event = await run.tell({ channel_post: post });
  assert.deepEqual([event.actor, event.conversation.type, event.conversation.id], [{ id: '-1004001', type: 'user', name: 'News' }, 'group', '-1004001']);
  const again = telegram.message(GROUP, ANN, 'big news', { sender_chat: CHANNEL, is_automatic_forward: true, forward_origin: { type: 'channel', chat: CHANNEL, message_id: 1 } });
  const copy = await run.tell(again);
  assert.deepEqual([copy.content.text, copy.data], ['big news', { context_only: true }]);
  const edited = await run.tell({ edited_message: { ...again, text: 'bigger news', edit_date: telegram.clock += 1 } });
  assert.deepEqual([edited.content.text, edited.data], ['bigger news', { context_only: true }]);
});

test('comments on a post of a channel are a thread, and answers stay in it', async t => {
  const run = await open(t);
  const { telegram } = run;
  const post = telegram.message(TALK, ANN, 'big news', { sender_chat: CHANNEL, is_automatic_forward: true, forward_origin: { type: 'channel', chat: CHANNEL, message_id: 1 } });
  post.message_thread_id = post.message_id;
  const told = await run.tell(post);
  assert.deepEqual([told.data, told.conversation.thread_id], [{ context_only: true }, null]);
  const first = await run.tell(telegram.message(TALK, ANN, ...called('is it true?').map((part, index) => (index ? { ...part, message_thread_id: post.message_id, reply_to_message: post } : part))));
  assert.deepEqual([first.conversation.thread_id, first.content.text], [told.message.id, '@nova_bot is it true?']);
  // An answer without a reference would stand in the group, where no reader of the channel sees it.
  const about = () => telegram.sent().at(-1).params.reply_parameters?.message_id;
  const sent = await run.call('message.reply', { message_id: first.message.id, content: text('yes') });
  assert.deepEqual([sent.thread_id, about()], [told.message.id, Number(first.message.id.split(':')[1])]);
  assert.equal(telegram.sent().at(-1).params.message_thread_id, undefined);
  for (const call of [['message.reply', { message_id: told.message.id }], ['message.send', { chat_id: told.message.id }]]) {
    await run.call(call[0], { ...call[1], content: text('more soon') });
    assert.equal(about(), post.message_id);
  }
  await run.call('message.react', { message_id: first.message.id, emoji_type: 'OnIt' });
  await wait('typing', () => telegram.last('sendChatAction'));
  assert.equal(telegram.last('sendChatAction').message_thread_id, undefined);
  const { messages } = await run.call('thread.messages', { thread_id: told.message.id });
  assert.deepEqual(messages.map(row => row.content.replace(/ \[in reply.*/, '')), ['big news', '@nova_bot is it true?', 'yes', 'more soon', 'more soon']);
  assert.deepEqual((await run.call('chat.list', { query: 'talk' })).chats.map(chat => chat.name), ['News talk']);
});

test('a comment on a post the bot never saw tells of it, and is answered where it stands', async t => {
  const run = await open(t);
  const { telegram } = run;
  const write = (chat, from, words, above, parent = above) => {
    const [line, more] = called(words);
    return telegram.message(chat, from, line, { ...more, message_thread_id: above.message_id, reply_to_message: parent });
  };
  const post = telegram.message(TALK, null, 'prices go up', { sender_chat: CHANNEL, is_automatic_forward: true });
  // Telegram shows what a message answers, but not what that answers in turn.
  const nested = await run.tell(write(TALK, ANN, 'is he right?', post, telegram.message(TALK, BOB, 'I doubt it')));
  assert.deepEqual([nested.content.text, nested.conversation.thread_id], ['[in reply to Bob Ray: "I doubt it"]\n@nova_bot is he right?', null]);
  const about = () => telegram.sent().at(-1).params.reply_parameters?.message_id;
  await run.call('message.reply', { message_id: nested.message.id, content: text('no') });
  assert.equal(about(), Number(nested.message.id.split(':')[1]));
  // Each part of a long answer says so, or it would stand outside.
  telegram.failures.push({ method: /^sendRichMessage$/, code: 400, description: 'Bad Request: no' });
  const before = telegram.sent().length + 1;
  await run.call('message.reply', { message_id: nested.message.id, content: text('no, and here is why\n'.repeat(400)) });
  const parts = telegram.sent().slice(before).map(call => call.params.reply_parameters?.message_id);
  assert.deepEqual([parts.length > 1, ...new Set(parts)], [true, Number(nested.message.id.split(':')[1])]);
  const direct = await run.tell(write(TALK, ANN, 'when?', post));
  assert.deepEqual([direct.content.text, direct.conversation.thread_id], ['[in reply to News: "prices go up"]\n@nova_bot when?', `-1005001:${post.message_id}`]);

  // Anybody can write in the name of a channel of theirs. That makes no post.
  const remark = telegram.message(GROUP, null, 'we meet at 5', { sender_chat: CHANNEL });
  const answer = await run.tell(write(GROUP, BOB, 'where?', remark));
  assert.deepEqual([answer.content.text, answer.conversation.thread_id], ['[in reply to News: "we meet at 5"]\n@nova_bot where?', null]);
});

test('lists, members and search know what was seen', async t => {
  const run = await open(t);
  const { telegram } = run;
  await run.tell([telegram.message(GROUP, ANN, 'the Invoice is late'), telegram.dm(ANN, 'invoice 7'), telegram.message(GROUP, BOB, 'ok')], 3);
  const { members, has_more: more } = await run.call('chat.members.list', { chat_id: '-2001' });
  assert.deepEqual(members.map(one => [one.user_id, one.name, one.is_bot, one.is_self]), [['777000111', 'Nova @nova_bot', true, true], ['1001', 'Olga Owner @olga', false, false], ['1003', 'Bob Ray @bob_ray', false, false], ['1002', 'Ann Lee', false, false]]);
  assert.equal(more, false);
  const { messages } = await run.call('message.search', { query: 'INVOICE' });
  assert.deepEqual(messages.map(row => [row.chat_id, row.sender.name, row.content]), [['1002', 'Ann Lee', 'invoice 7'], ['-2001', 'Ann Lee', 'the Invoice is late']]);
  assert.equal((await run.call('message.search', { query: 'invoice', chat_id: '-2001' })).messages.length, 1);
  const [{ create_time: latest }, { create_time: earlier }] = messages;
  const within = async range => (await run.call('message.search', { query: 'invoice', ...range })).messages.map(row => row.create_time);
  assert.deepEqual([await within({ start: latest }), await within({ end: earlier }), await within({ start: '2001-01-01T00:00:00Z', end: '2002-01-01T00:00:00+08:00' })], [[latest], [earlier], []]);

  // Whoever left is no member, nor is a channel. Somebody who has said nothing may be.
  await run.tell([telegram.message(GROUP, ANN, null, { left_chat_member: ANN }), telegram.message(GROUP, null, 'news', { sender_chat: CHANNEL })], 2);
  const after = await run.call('chat.members.list', { chat_id: '-2001' });
  assert.deepEqual([after.members.map(one => one.name), after.has_more], [['Nova @nova_bot', 'Olga Owner @olga', 'Bob Ray @bob_ray'], true]);
  await run.tell(telegram.message(GROUP, ANN, 'back again'));
  assert.equal((await run.call('chat.members.list', { chat_id: '-2001' })).members.length, 4);
  assert.deepEqual((await run.call('chat.list', { query: 'ann' })).chats, [{ chat_id: '1002', name: 'Ann Lee', chat_status: 'normal', chat_type: 'p2p', external: true }]);
});

test('an answer is never longer than Core takes', async t => {
  const run = await open(t);
  const { telegram } = run;
  const topic = telegram.topic('Orders');
  await run.tell(topic);
  const many = Array.from({ length: 90 }, (_, number) => telegram.inTopic(topic, ANN, `${number} ${'你好世界'.repeat(1000)}`));
  await run.tell(many, 90);
  const id = `-1003001:${topic.message_id}`;
  const latest = await run.call('chat.messages', { chat_id: id, limit: 100 });
  const found = await run.call('message.search', { query: '世界', limit: 100 });
  const thread = await run.call('thread.messages', { thread_id: id, limit: 100 });
  for (const answer of [latest, found, thread]) {
    assert.ok(Buffer.byteLength(JSON.stringify(answer)) < 950_000);
    assert.equal(answer.has_more, true);
  }
  const ends = ({ messages }) => [messages[0], messages.at(-1)].map(row => parseInt(row.content, 10));
  assert.deepEqual([ends(latest)[0], ends(found)[0], ends(thread)[1]], [89, 89, 89]);
});

test('only own messages are taken back', async t => {
  const run = await open(t);
  const { telegram } = run;
  const theirs = await run.tell(telegram.dm(ANN, 'mine'));
  await assert.rejects(run.call('message.retract', { message_id: theirs.message.id }), /Only messages you sent/);
  const sent = await run.call('message.send', { chat_id: '1002', content: text('oops') });
  assert.deepEqual(await run.call('message.retract', { message_id: sent.message_id }), { message_id: sent.message_id, retracted: true });
  assert.equal((await run.call('chat.messages', { chat_id: '1002' })).messages[0].content, '[recalled]');
});

test('what came in while Core was away is told after the next start', async t => {
  const run = await open(t);
  const { telegram, client } = run;
  await run.tell(telegram.dm(ANN, 'first'));
  await client.pause();
  telegram.push({ message: telegram.dm(ANN, 'second') });
  await wait('the update to be kept', () => client.app.store.staged());
  await client.stop();
  assert.equal(run.events.length, 1);
  telegram.push({ message: telegram.dm(ANN, 'third') });
  const again = new Client({ state: run.state, env: variables, host: telegram.host, logger, tuning: { wait: quick, takeOver: 20 } });
  t.after(() => again.stop());
  await again.check();
  const events = [];
  await again.start(async event => { events.push(event.content.text); }, async () => {});
  await wait('both', () => events.length === 2);
  assert.deepEqual(events, ['second', 'third']);
});

test('an edit and a click that did not reach Core are told after the next start', async t => {
  const run = await open(t);
  const { telegram } = run;
  const message = telegram.message(GROUP, ANN, 'at 3');
  await run.tell(message);
  const sent = await run.call('message.send', { chat_id: '-2001', content: text('[choices: When? | Monday | Friday]') });
  await run.client.stop();
  const start = async emit => {
    const client = new Client({ state: run.state, env: variables, host: telegram.host, logger, tuning: { wait: quick, takeOver: 20 } });
    t.after(() => client.stop());
    await client.check();
    await client.start(emit, async () => {});
    return client;
  };
  const buttons = { message_id: Number(sent.message_id.split(':')[1]), date: 0, chat: GROUP };
  const edit = (one, words) => [{ edited_message: { ...one, text: words, edit_date: telegram.clock += 1 } }, words];
  for (const [update, words] of [edit(message, 'at 4'), edit(telegram.message(GROUP, BOB, 'not seen'), 'at 5'), [telegram.click(ANN, buttons, 'c0'), '[chose: Monday]']]) {
    let tries = 0;
    const first = await start(async () => { tries += 1; throw new Error('Core is gone'); });
    telegram.push(update);
    await wait('the first try', () => tries);
    await first.stop();
    const told = [];
    const next = await start(async event => { told.push(event.content.text); });
    await wait('it to be told', () => told.length);
    await next.stop();
    assert.deepEqual(told, [words]);
  }
});

test('it goes on after a break, and gives up where that is no use', async t => {
  const run = await open(t);
  const { telegram } = run;
  for (const poll of [1, 2]) { telegram.server.closeAllConnections(); await wait(`connection ${poll}`, () => telegram.receiving); }
  assert.equal((await run.tell(telegram.dm(ANN, 'still here'))).content.text, 'still here');
  assert.equal(run.failed, null);
  telegram.webhook = 'https://elsewhere';
  telegram.server.closeAllConnections();
  await wait('the end', () => run.failed);
  assert.match(run.failed, /This bot has a webhook/);
  assert.ok(logs.length > 0);
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(TOKEN.split(':')[1]));
});
