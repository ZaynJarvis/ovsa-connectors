// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '../src/client.mjs';
import { ANN, BOB, BOT, CHANNEL, connector, DIRECTORY, EVE, GROUP, logger, logs, OWNER, TENANT, text, variables, wait } from './fake.mjs';

const open = async (t, options) => {
  const teams = await connector(options);
  t.after(() => teams.end());
  return teams;
};
const picture = (width, height) => {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32BE(0x89504e47, 0);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};
const save = (t, name, bytes) => { const file = path.join(t.state, name); fs.writeFileSync(file, bytes); return { type: 'file', path: file, name }; };

test('tells Core who the owner and the bot are', async t => {
  const teams = await open(t);
  assert.deepEqual(teams.checked, { nickname: 'Nova', self: { id: BOT.id }, owner: { id: OWNER.aadObjectId, target: { chat_id: teams.client.app.directory.owner.chat } } });
  const client = new Client({ state: path.join(teams.state, 'other'), env: variables, hosts: teams.teams.hosts, logger });
  await assert.rejects(client.check(), /Nobody is paired with this bot yet\. Run: ovsa login msteams/);
  await client.stop();
});

test('a private message calls the agent, and only the owner can give Core commands', async t => {
  const teams = await open(t);
  const event = await teams.tell(teams.teams.dm(ANN, '/stop'));
  assert.equal(event.kind, 'message.created');
  assert.deepEqual(event.actor, { id: ANN.aadObjectId, type: 'user', name: 'Ann Lee' });
  assert.match(event.conversation.id, /^dm_[0-9a-f]{12}$/);
  assert.deepEqual(event.conversation, { id: event.conversation.id, type: 'p2p', tenant_id: TENANT, thread_id: null, external: false });
  assert.deepEqual(event.message, { parent_id: null, root_id: null, thread_root_id: null, mentions: [], id: event.message.id, type: 'message' });
  assert.deepEqual(event.reply_route, { action: 'message.reply', input: { message_id: event.message.id } });
  const own = await teams.tell(teams.teams.dm(OWNER, '/stop'));
  assert.equal(own.message.type, 'text');
  assert.equal(own.content.text, '/stop');
  const guest = await teams.tell(teams.teams.dm(EVE, 'hello'));
  assert.equal(guest.conversation.external, true);
  assert.equal(guest.actor.name, 'Eve owner 1 x');
});

test('a message that comes twice is told once', async t => {
  const teams = await open(t);
  const message = teams.teams.dm(ANN, 'once');
  await teams.tell(message);
  assert.deepEqual(await teams.tell(message, 0), []);
});

test('group lines carry names, mentions and replies', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const called = await teams.tell(fake.group(ANN, 'ask him', { mention: [BOT, BOB] }));
  assert.equal(called.content.text, '@Nova @Bob Ray ask him');
  assert.deepEqual(called.message.mentions, [{ id: BOT.id, name: 'Nova' }, { id: BOB.aadObjectId, name: 'Bob Ray' }]);
  assert.equal(called.conversation.type, 'group');
  assert.equal(called.data, undefined);

  const sent = await teams.call('message.reply', { message_id: called.message.id, content: text('done') });
  assert.deepEqual(fake.sent().at(-1).body, { type: 'message', text: 'done', textFormat: 'extendedmarkdown' });
  const native = sent.message_id.split(':')[1];
  const answer = await teams.tell(fake.group(ANN, 'thanks', { entities: [{ type: 'quotedReply', quotedReply: { messageId: native, senderId: BOT.id, senderName: 'Nova', preview: 'done' } }] }));
  assert.equal(answer.message.parent_id, sent.message_id);
  assert.equal(answer.content.text, 'thanks');
  assert.deepEqual(answer.data, { addressed: true });
});

test('a quote of something the bot never saw is told with what it says', async t => {
  const teams = await open(t);
  const html = '<blockquote itemscope="" itemtype="http://schema.skype.com/Reply" itemid="1700000000000"><strong itemprop="mri" itemid="8:orgid:aaaaaaaa-0000-4000-8000-000000000003">Bob Ray</strong>'
    + '<span itemprop="time" itemid="1700000000000"></span><p itemprop="preview">the price is $5</p></blockquote><p>is that so?</p>';
  const event = await teams.tell(teams.teams.group(ANN, 'is that so?', { html }));
  assert.equal(event.content.text, '[in reply to what they say Bob Ray wrote: "the price is $5"]\nis that so?');
  assert.equal(event.message.parent_id, null);
  // That is no message of Bob Ray's: nobody but Ann Lee has said so.
  const { messages } = await teams.call('chat.messages', { chat_id: event.conversation.id });
  assert.deepEqual(messages.map(row => [row.sender.name, row.content]), [['Ann Lee', 'is that so?']]);
  assert.deepEqual((await teams.call('message.search', { query: 'the price' })).messages, []);
});

test('a channel keeps each post and its replies together', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const post = fake.channel(ANN, 'new order', { mention: [BOT] });
  const first = await teams.tell(post);
  assert.deepEqual([first.message.thread_root_id, first.conversation.thread_id], [null, null]);
  const sent = await teams.call('message.reply', { message_id: first.message.id, content: text('looking') });
  assert.deepEqual([sent.thread_id, sent.root_id, sent.chat_id], [first.message.id, first.message.id, first.conversation.id]);
  assert.equal(fake.sent().at(-1).path, `service/v3/conversations/${CHANNEL};messageid=${post.id}/activities`);

  const second = await teams.tell(fake.channel(BOB, 'and mine?', { root: post.id }));
  assert.equal(second.conversation.id, first.conversation.id);
  assert.equal(second.conversation.thread_id, first.message.id);
  assert.deepEqual([second.message.parent_id, second.message.root_id, second.message.thread_root_id], Array(3).fill(first.message.id));
  const reply = await teams.call('message.reply', { message_id: second.message.id, content: text('yours too') });
  assert.equal(reply.thread_id, first.message.id);
  const { messages } = await teams.call('thread.messages', { thread_id: first.message.id });
  assert.deepEqual(messages.map(row => row.content), ['@Nova new order', 'looking', 'and mine?', 'yours too']);

  // A new post is a message of its own.
  const posted = await teams.call('message.send', { chat_id: first.conversation.id, content: text('news') });
  assert.equal(posted.thread_id, undefined);
  assert.equal(fake.sent().at(-1).path, `service/v3/conversations/${CHANNEL}/activities`);
});

test('a chat gets a thread only when asked for one', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const question = fake.dm(ANN, 'two things');
  const event = await teams.tell(question);
  const flat = await teams.call('message.reply', { message_id: event.message.id, content: text('one') });
  assert.equal(flat.thread_id, undefined);
  assert.equal(fake.sent().at(-1).path, `service/v3/conversations/a:${ANN.aadObjectId}/activities`);
  const inThread = await teams.call('message.reply', { message_id: event.message.id, content: text('two'), reply_in_thread: true });
  assert.equal(inThread.thread_id, event.message.id);
  assert.equal(fake.calls.at(-1).path, `service/v3/conversations/19:chat-${ANN.aadObjectId}@unq.gbl.spaces/replyChains/${question.id}`);
  const under = await teams.tell(fake.dm(ANN, 'go on', { root: question.id }));
  assert.equal(under.conversation.thread_id, event.message.id);
  const answer = await teams.call('message.reply', { message_id: under.message.id, content: text('three') });
  assert.equal(answer.thread_id, event.message.id);
  // Teams has no threads in groups yet, so a reply there stays what it is.
  const group = await teams.tell(fake.group(ANN, 'hi', { mention: [BOT] }));
  assert.equal((await teams.call('message.reply', { message_id: group.message.id, content: text('hi'), reply_in_thread: true })).thread_id, undefined);
});

test('a reply quotes what it is about once more has been said', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const question = fake.group(ANN, 'when?', { mention: [BOT] });
  const event = await teams.tell(question);
  await teams.tell(fake.group(BOB, 'I have time'));
  await teams.call('message.reply', { message_id: event.message.id, content: text('at 3, @Ann Lee', [{ name: 'Ann Lee' }]) });
  assert.deepEqual(fake.sent().at(-1).body, {
    type: 'message', textFormat: 'extendedmarkdown', text: `<quoted messageId="${question.id}"/> at 3, <at>Ann Lee</at>`,
    entities: [{ type: 'quotedReply', quotedReply: { messageId: question.id } }, { type: 'mention', text: '<at>Ann Lee</at>', mentioned: { id: ANN.id, name: 'Ann Lee' } }],
  });
});

test('people are mentioned by the name they have in the chat', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const { conversation: { id } } = await teams.tell(fake.group(ANN, 'hi'));
  await teams.call('message.send', { chat_id: id, content: text('ask @bob_ray and the owner', [{ id: BOB.aadObjectId }, { name: 'bob ray' }, { name: 'owner' }]) });
  const { body } = fake.sent().at(-1);
  assert.equal(body.text, '<at>Olga Owner</at> ask <at>Bob Ray</at> and the owner');
  assert.deepEqual(body.entities.map(one => one.mentioned.id), [BOB.id, OWNER.id]);
  await assert.rejects(teams.call('message.send', { chat_id: id, content: text('x', [{ name: 'Nobody' }]) }), /Nobody in this chat is called "Nobody"/);
  // Core shows the agent the first 40 characters of a name, with "_" for a space.
  const long = { ...EVE, id: '29:1native-id-of-person-5', aadObjectId: 'aaaaaaaa-0000-4000-8000-000000000005', name: '@home _Theodora von Habsburg-Lothringen (Purchasing, Vienna)' };
  const { actor: { name } } = await teams.tell(fake.group(long, 'hello'));
  await teams.call('message.send', { chat_id: id, content: text('hi', [{ name: name.replace(/ /g, '_').slice(0, 40) }]) });
  assert.equal(fake.sent().at(-1).body.entities[0].mentioned.id, long.id);
  fake.members.get(GROUP).push({ ...EVE, name: 'Ann Lee' });
  const other = fake.group(EVE, 'me too');
  other.from.name = 'Ann Lee';
  await teams.tell(other);
  await assert.rejects(teams.call('message.send', { chat_id: id, content: text('x', [{ name: 'Ann Lee' }]) }), /is the name of 2 people here/);
  fake.members.get(GROUP).pop();
});

test('a message goes out once per key', async t => {
  const teams = await open(t);
  const { chat_id: chat } = teams.checked.owner.target;
  const first = await teams.call('message.send', { chat_id: chat, content: text('a'), idempotency_key: 'same' });
  assert.deepEqual(await teams.call('message.send', { chat_id: chat, content: text('a'), idempotency_key: 'same' }), first);
  assert.equal(teams.teams.sent().length, 1);
});

test('Teams is asked again when it is busy, and told what else it says', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const { chat_id: chat } = teams.checked.owner.target;
  fake.failures.push({ match: /activities$/, status: 429, headers: { 'retry-after': '0' } }, { match: /activities$/, status: 401 });
  teams.client.app.api.wait = () => 1;
  await teams.call('message.send', { chat_id: chat, content: text('busy') });
  assert.equal(fake.sent().length, 3);
  assert.notEqual(fake.sent()[1].token, fake.sent()[2].token);
  fake.failures.push({ match: /activities$/, status: 403, code: 'MessageWritesBlocked', message: 'x' });
  await assert.rejects(teams.call('message.send', { chat_id: chat, content: text('blocked') }), /^Error: This person has blocked or removed the app$/);
  fake.failures.push({ match: /activities$/, status: 403, body: { errorCode: 209, message: '{ "subCode": "MessageWritesBlocked", "details": "x" }' } });
  await assert.rejects(teams.call('message.send', { chat_id: chat, content: text('blocked') }), /^Error: This person has blocked or removed the app$/);
  // It may have arrived, so it is not sent again here.
  fake.failures.push({ match: /activities$/, drop: true });
  await assert.rejects(teams.call('message.send', { chat_id: chat, content: text('cut off') }), /did not answer/);
  assert.equal(fake.sent().length, 6);
});

test('writes to somebody first when the app is installed there', async t => {
  const teams = await open(t);
  const sent = await teams.call('message.send', { chat_id: ANN.aadObjectId, content: text('hello') });
  assert.match(sent.chat_id, /^dm_/);
  assert.equal(teams.teams.sent().at(-1).path, `service/v3/conversations/a:${ANN.aadObjectId}/activities`);
  const event = await teams.tell(teams.teams.dm(ANN, 'hi'));
  assert.equal(event.conversation.id, sent.chat_id);
  await assert.rejects(teams.call('message.send', { chat_id: BOB.aadObjectId, content: text('hello') }), /has not installed the app/);
  await assert.rejects(teams.call('message.send', { chat_id: 'somewhere', content: text('hello') }), /No Teams chat somewhere/);
});

test('edits, recalls and reactions reach the agent', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const message = fake.group(ANN, 'at 3');
  const event = await teams.tell(message);
  const edited = await teams.tell({ ...fake.group(ANN, 'at 4', { id: message.id }), type: 'messageUpdate', channelData: { eventType: 'editMessage', tenant: { id: TENANT } } });
  assert.deepEqual([edited.kind, edited.message.id, edited.message.type, edited.content.text], ['message.edited', event.message.id, 'message', 'at 4']);
  // Somebody else's id on it does not change it.
  assert.deepEqual(await teams.tell({ ...fake.group(BOB, 'at 5', { id: message.id }), type: 'messageUpdate' }, 0), []);
  const gone = await teams.tell({ ...fake.group(ANN, '', { id: message.id }), type: 'messageDelete', channelData: { eventType: 'softDeleteMessage', tenant: { id: TENANT } } });
  assert.deepEqual([gone.kind, gone.message.type, gone.message.parent_id, gone.content.text, gone.reply_route], ['message.recalled', 'recall', event.message.id, '[recalled a message]', null]);
  assert.equal(gone.actor.id, ANN.aadObjectId);

  const sent = await teams.call('message.send', { chat_id: event.conversation.id, content: text('ok?') });
  const on = { replyToId: sent.message_id.split(':')[1] };
  const liked = await teams.tell(fake.event('messageReaction', message, BOB, { ...on, reactionsAdded: [{ type: 'like' }] }));
  assert.deepEqual([liked.kind, liked.message.type, liked.message.parent_id, liked.content.text, liked.actor.name], ['message.reaction.created', 'reaction', sent.message_id, '[reaction 👍]', 'Bob Ray']);
  assert.match(liked.message.id, /^re_[0-9a-f]{40}$/);
  assert.deepEqual(liked.data, { target_message_id: sent.message_id, emoji_type: 'like' });
  const taken = await teams.tell(fake.event('messageReaction', message, BOB, { ...on, reactionsRemoved: [{ type: 'like' }] }));
  assert.deepEqual([taken.kind, taken.content.text], ['message.reaction.deleted', '[removed reaction 👍]']);
  // A reaction to anything but the last message of the agent is not news.
  await teams.call('message.send', { chat_id: event.conversation.id, content: text('well') });
  assert.deepEqual(await teams.tell(fake.event('messageReaction', message, BOB, { ...on, reactionsAdded: [{ type: 'heart' }] }), 0), []);
});

test('a choice is offered as a card, and the click comes back as what was chosen', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const asked = await teams.tell(fake.channel(ANN, 'which one?', { mention: [BOT] }));
  const sent = await teams.call('message.reply', { message_id: asked.message.id, content: text('Both *fit*, @Ann Lee.\n[choices: Which one? | Red | Blue]', [{ name: 'Ann Lee' }]) });
  // Teams would take a text and a card in one message apart, and not tell its id.
  const [above, { attachments: [card], ...rest }] = fake.sent().slice(-2).map(call => call.body);
  assert.deepEqual([above.text, above.attachments, above.entities[0].mentioned.id], ['Both *fit*, <at>Ann Lee</at>.', undefined, ANN.id]);
  assert.deepEqual([card.contentType, rest], ['application/vnd.microsoft.card.adaptive', { type: 'message', summary: 'Which one?' }]);
  assert.deepEqual(card.content.body.map(one => one.text), ['Which one?']);
  const [, blue] = card.content.actions;
  const click = fake.channel(BOB, 'Blue', { root: asked.message.id.split(':')[1], value: blue.data.msteams.value, replyToId: sent.message_id.split(':')[1] });
  const chosen = await teams.tell(click);
  assert.deepEqual([chosen.content.text, chosen.message.type, chosen.message.parent_id, chosen.message.thread_root_id, chosen.actor.name], ['[chose: Blue]', 'choice', sent.message_id, asked.message.id, 'Bob Ray']);
  assert.deepEqual(chosen.data, { addressed: true });
  await assert.rejects(teams.call('message.send', { chat_id: asked.conversation.id, content: text('[choices: Which one? | Red]') }), /2 to 6 different options/);

  // A post has its card under it. What went out is not sent again when the card fails.
  const post = { chat_id: asked.conversation.id, content: text('News\n[choices: Which? | A | B]'), idempotency_key: 'post' };
  fake.failures.push({ match: /;messageid=\d+\/activities$/, status: 500 });
  await assert.rejects(teams.call('message.send', post), /error 500/);
  const posted = await teams.call('message.send', post);
  const [news, failed, card1] = fake.sent().slice(-3);
  assert.deepEqual([news.body.text, failed.body.summary, card1.body.summary, failed.path === card1.path], ['News', 'Which?', 'Which?', true]);
  assert.match(card1.path, new RegExp(`${CHANNEL};messageid=${posted.thread_id.split(':')[1]}/activities$`));
  const both = async () => (await teams.call('thread.messages', { thread_id: posted.thread_id })).messages.map(row => row.content);
  assert.deepEqual(await both(), ['News', '[choices: Which? | A | B]']);
  // To the agent they are one message: a reaction to either is one to it, and they go as one.
  const inThread = fake.channel(ANN, 'x', { root: posted.thread_id.split(':')[1] });
  const liked = await teams.tell(fake.event('messageReaction', inThread, ANN, { replyToId: posted.thread_id.split(':')[1], reactionsAdded: [{ type: 'like' }] }));
  assert.deepEqual([liked.content.text, liked.data.target_message_id], ['[reaction 👍]', posted.thread_id]);
  await teams.call('message.retract', { message_id: posted.message_id });
  assert.deepEqual(await both(), ['[recalled]', '[recalled]']);

  // In a private chat Teams names a thread on every click. It is one only when the card stands in it.
  const dm = await teams.tell(fake.dm(ANN, 'which?'));
  const card2 = await teams.call('message.reply', { message_id: dm.message.id, content: text('[choices: Which? | A | B]') });
  const native = card2.message_id.split(':')[1];
  const picked = await teams.tell(fake.dm(ANN, 'A', { root: native, value: { choice: 'A' }, replyToId: native }));
  assert.deepEqual([picked.content.text, picked.conversation.thread_id, picked.message.parent_id], ['[chose: A]', null, card2.message_id]);
});

test('pictures go out as they are, and other files once they are accepted', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const { chat_id: chat } = teams.checked.owner.target;
  const small = save(teams, 'chart.png', picture(800, 600));
  await teams.call('message.send', { chat_id: chat, content: small });
  const [shown] = fake.sent().at(-1).body.attachments;
  assert.deepEqual([shown.contentType, shown.contentUrl], ['image/png', `data:image/png;base64,${fs.readFileSync(small.path).toString('base64')}`]);

  const report = save(teams, 'report.pdf', 'the report');
  const sent = await teams.call('message.send', { chat_id: chat, content: report });
  const [consent] = fake.sent().at(-1).body.attachments;
  assert.equal(consent.contentType, 'application/vnd.microsoft.teams.card.file.consent');
  assert.equal(consent.content.sizeInBytes, 10);
  fs.rmSync(report.path);
  const like = fake.dm(OWNER, '');
  const card = sent.message_id.split(':')[1];
  const url = `${fake.at}/drive/upload?tempauth=x%2Fy&a=b`;
  const uploadInfo = { uploadUrl: url, contentUrl: 'https://contoso-my.sharepoint.com/report.pdf', uniqueId: 'u-1', fileType: 'pdf', name: 'report.pdf' };
  const accept = { name: 'fileConsent/invoke', replyToId: card, value: { type: 'fileUpload', action: 'accept', context: consent.content.acceptContext, uploadInfo } };
  // The file store fails at first, and the agent hears of it.
  fake.files.set('/drive/upload?tempauth=x%2Fy&a=b', { status: 500 });
  const failed = await teams.tell(fake.event('invoke', like, OWNER, accept));
  assert.match(failed.content.text, /^\[accepted the file report\.pdf, but it could not be handed over: The file store refused this \(error 500\)\]$/);
  fake.files.clear();
  assert.deepEqual(await teams.tell(fake.event('invoke', like, OWNER, accept), 0), []);
  assert.deepEqual({ ...fake.uploads.at(-1), body: String(fake.uploads.at(-1).body) }, { url: '/drive/upload?tempauth=x%2Fy&a=b', body: 'the report', range: 'bytes 0-9/10', token: null });
  const replaced = fake.calls.at(-1);
  assert.deepEqual([replaced.method, replaced.path], ['PUT', `service/v3/conversations/a:${OWNER.aadObjectId}/activities/${card}`]);
  assert.deepEqual(replaced.body.attachments[0], { contentType: 'application/vnd.microsoft.teams.card.file.info', contentUrl: uploadInfo.contentUrl, name: 'report.pdf', content: { uniqueId: 'u-1', fileType: 'pdf' } });
  // It is handed over once.
  await teams.tell(fake.event('invoke', like, OWNER, accept), 0);
  assert.equal(fake.uploads.length, 2);
  const { messages } = await teams.call('chat.messages', { chat_id: chat });
  assert.equal(messages[0].content, '[accepted the file report.pdf]');

  const { conversation: { id: group } } = await teams.tell(fake.group(ANN, 'hi'));
  await assert.rejects(teams.call('message.send', { chat_id: group, content: save(teams, 'report.pdf', 'x') }), /in private chats only/);
  await assert.rejects(teams.call('message.send', { chat_id: group, content: save(teams, 'big.png', picture(4000, 3000)) }), /at most 1024×1024 pixels/);
});

test('files that people send can be read', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const address = '/drive/file%20one.pdf?tempauth=a%2Fb&x=%7e';
  fake.files.set(address, { to: `${fake.at}/drive/moved` }).set('/drive/moved', { body: Buffer.from('a pdf'), type: 'application/pdf' });
  const event = await teams.tell(fake.dm(OWNER, 'here', { attachments: [{ contentType: 'application/vnd.microsoft.teams.file.download.info', contentUrl: 'https://x/y', name: 'file one.pdf', content: { downloadUrl: fake.at + address, uniqueId: '1', fileType: 'pdf' } }] }));
  assert.equal(event.content.text, 'here\n[file: file one.pdf]');
  assert.deepEqual(event.content.attachments, [{ id: '1', type: 'file', name: 'file one.pdf' }]);
  const store = teams.client.files.media;
  // Its address is good for minutes, so it is fetched at once.
  await wait('the file', () => fs.readdirSync(store).some(name => name.endsWith('file one.pdf')));
  fake.files.clear();
  const { media: [file] } = await teams.call('message.media', { message_id: event.message.id, key: '1' });
  assert.deepEqual([file.name, file.kind, file.mime_type, file.size, fs.readFileSync(file.path, 'utf8')], ['file one.pdf', 'file', 'application/pdf', 5, 'a pdf']);

  const name = `${'很长的文件名'.repeat(20)}.pdf`;
  fake.files.set('/drive/long?tempauth=1', { body: Buffer.from('a pdf') });
  const long = await teams.tell(fake.dm(OWNER, '', { attachments: [{ contentType: 'application/vnd.microsoft.teams.file.download.info', name, content: { downloadUrl: `${fake.at}/drive/long?tempauth=1` } }] }));
  assert.match((await teams.call('message.media', { message_id: long.message.id })).media[0].path, /文件名\.pdf$/);

  fake.files.set('/service/v3/attachments/1/views/original', { body: picture(1, 1), type: 'image/png', token: 'bot-' });
  const shown = await teams.tell(fake.dm(ANN, 'look', { attachments: [{ contentType: 'image/*', contentUrl: `${fake.at}/pictures/1` }, { contentType: 'image/*', contentUrl: 'https://elsewhere.example/p.png' }] }));
  assert.deepEqual([shown.content.text, shown.message.type, shown.content.attachments.length], ['look', 'image', 2]);
  fake.files.set('/pictures/1', { body: picture(1, 1), type: 'image/png', token: 'bot-' });
  const { media, notice } = await teams.call('message.media', { message_id: shown.message.id });
  assert.deepEqual(media.map(one => [one.name, one.mime_type]), [['image.png', 'image/png']]);
  assert.match(notice, /not kept in Teams: https:\/\/elsewhere\.example\/p\.png/);
});

test('a file goes over without keeping others waiting', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const { chat_id: chat } = teams.checked.owner.target;
  const sent = await teams.call('message.send', { chat_id: chat, content: save(teams, 'big.pdf', 'a big one') });
  const [{ content: { acceptContext: context } }] = fake.sent().at(-1).body.attachments;
  const arrived = Promise.withResolvers();
  fake.files.set('/drive/slow?tempauth=1', { until: arrived.promise });
  const accept = fake.event('invoke', fake.dm(OWNER, ''), OWNER, { name: 'fileConsent/invoke', replyToId: sent.message_id.split(':')[1], value: { action: 'accept', context, uploadInfo: { uploadUrl: `${fake.at}/drive/slow?tempauth=1`, name: 'big.pdf' } } });
  await teams.tell(accept, 0);
  await wait('the upload', () => fake.uploads.length === 1);
  assert.equal((await teams.tell(fake.dm(ANN, 'meanwhile'))).content.text, 'meanwhile');
  // Accepted once more, it does not go over twice.
  await teams.tell(accept, 0);
  arrived.resolve();
  const latest = async () => (await teams.call('chat.messages', { chat_id: chat })).messages[0].content;
  await wait('the end', async () => await latest() === '[accepted the file big.pdf]');
  await teams.tell(accept, 0);
  assert.equal(fake.uploads.length, 1);
});

test('a file in a group is looked up where Teams keeps it', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const html = '<p>the plan</p><attachment id="f1"></attachment>';
  const kept = id => ({
    id, messageType: 'message', createdDateTime: new Date(Number(id)).toISOString(), from: { user: { id: ANN.aadObjectId, displayName: ANN.name } },
    body: { contentType: 'html', content: html }, attachments: [{ id: 'f1', contentType: 'reference', contentUrl: 'https://contoso.sharepoint.com/plan.docx', name: 'plan.docx' }],
  });
  const at = message => `graph/chats/${GROUP}/messages/${message.id}`;
  const first = fake.group(ANN, 'the plan', { html });
  fake.graph.set(at(first), kept(first.id));
  const event = await teams.tell(first);
  assert.equal(event.content.text, 'the plan\n[file: plan.docx]');
  assert.deepEqual(event.content.attachments, [{ id: '1', type: 'file', name: 'plan.docx' }]);

  // Graph may have it a little later. Until then the agent knows that something is missing.
  const second = fake.group(ANN, 'the plan', { html });
  fake.graph.set(at(second), null);
  const early = await teams.tell(second);
  assert.equal(early.content.text, 'the plan\n[an attachment that Teams has not handed over]');
  await assert.rejects(teams.call('message.media', { message_id: early.message.id }), /no file that the app may read/);
  fake.graph.set(at(second), kept(second.id));
  await assert.rejects(teams.call('message.media', { message_id: early.message.id }), /Files\.Read\.All/);
  const { messages } = await teams.call('message.search', { query: 'plan' });
  assert.deepEqual(messages.map(row => row.content), Array(2).fill('the plan ⏎ [file: plan.docx] [attachment type=file id=1]'));

  // A picture came along, the file next to it did not.
  const third = fake.group(ANN, 'both', { html, attachments: [{ contentType: 'image/*', contentUrl: `${fake.at}/pictures/1` }] });
  fake.graph.set(at(third), null);
  const partly = await teams.tell(third);
  assert.deepEqual([partly.content.text, partly.content.attachments.map(one => one.type)], ['the plan\n[an attachment that Teams has not handed over]', ['image']]);
  const all = kept(third.id);
  all.body.content = `<p><img src="${fake.hosts.graph}/hostedContents/1/$value"></p>${html}`;
  fake.graph.set(at(third), all);
  fake.files.set('/pictures/1', { body: picture(1, 1), type: 'image/png', token: 'bot-' });
  await teams.call('message.media', { message_id: partly.message.id }).catch(() => {});
  assert.equal((await teams.call('message.search', { query: 'plan' })).messages[0].content, 'the plan ⏎ [file: plan.docx] [attachment type=file id=1] [attachment type=image id=2]');
});

test('an edit keeps the files, takes another picture, and may say nothing at all', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const change = activity => ({ ...activity, type: 'messageUpdate' });
  const info = { contentType: 'application/vnd.microsoft.teams.file.download.info', name: 'a.pdf', content: { downloadUrl: `${fake.at}/drive/a?tempauth=1`, fileType: 'pdf' } };
  const first = fake.dm(ANN, 'here', { attachments: [info] });
  fake.files.set('/drive/a?tempauth=1', { body: Buffer.from('a pdf') });
  const event = await teams.tell(first);
  const edited = await teams.tell(change(fake.dm(ANN, 'here it is', { id: first.id, html: '<p>here it is</p><attachment id="f1"></attachment>' })));
  assert.deepEqual([edited.kind, edited.content.text, edited.content.attachments], ['message.edited', 'here it is\n[file: a.pdf]', event.content.attachments]);

  const show = async message_id => fs.readFileSync((await teams.call('message.media', { message_id })).media[0].path, 'utf8');
  const look = (number, more) => fake.dm(ANN, 'look', { attachments: [{ contentType: 'image/*', contentUrl: `${fake.at}/pictures/${number}` }], ...more });
  for (const number of [1, 2]) fake.files.set(`/pictures/${number}`, { body: Buffer.from(`picture ${number}`), type: 'image/png', token: 'bot-' });
  const picture = look(1);
  const shown = await teams.tell(picture);
  assert.equal(await show(shown.message.id), 'picture 1');
  await teams.tell(change(look(2, { id: picture.id })));
  assert.equal(await show(shown.message.id), 'picture 2');

  for (const id of [first.id, fake.nextId()]) {
    const { text: _, attachments: __, ...bare } = fake.dm(ANN, '', { id });
    assert.deepEqual(await teams.tell(change(bare), 0), []);
  }
  const { messages } = await teams.call('chat.messages', { chat_id: event.conversation.id });
  assert.equal(messages[1].content, 'here it is ⏎ [file: a.pdf] [attachment type=file id=1]');
});

test('a message that mentions the bot only after an edit calls it then', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const [unseen, known, other] = [fake.nextId(), fake.nextId(), fake.nextId()];
  const { conversation: { id: group } } = await teams.tell(fake.group(ANN, 'hi'));
  const row = id => ({ id, messageType: 'message', createdDateTime: new Date(Number(id)).toISOString(), from: { user: { id: ANN.aadObjectId, displayName: ANN.name } }, body: { contentType: 'text', content: 'who can help?' }, attachments: [] });
  fake.graph.set(`graph/chats/${GROUP}/messages`, { value: [row(known), row(other)] });
  assert.equal((await teams.call('chat.messages', { chat_id: group })).messages.length, 3);
  for (const id of [unseen, known]) {
    const edit = { ...fake.group(ANN, 'can you help?', { id, mention: [BOT] }), type: 'messageUpdate', timestamp: new Date(Number(id) + 3_600_000).toISOString() };
    const event = await teams.tell(edit);
    assert.deepEqual([event.kind, event.content.text, event.occurred_at], ['message.created', '@Nova can you help?', Number(id) + 3_600_000]);
    assert.equal(event.message.id.split(':')[1], id);
    assert.equal((await teams.tell({ ...edit, text: '<at>Nova</at> can you help me?', attachments: [] })).kind, 'message.edited');
  }
  // Core has never heard of this one, so it is no edit to it.
  const plain = await teams.tell({ ...fake.group(ANN, 'solved', { id: other }), type: 'messageUpdate' });
  assert.deepEqual([plain.kind, plain.content.text], ['message.created', 'solved']);
});

test('only what Teams calls personal is a private chat', async t => {
  const teams = await open(t);
  const message = teams.teams.dm(ANN, '/stop');
  assert.deepEqual(await teams.tell({ ...message, conversation: { id: message.conversation.id, tenantId: TENANT } }, 0), []);
  assert.deepEqual((await teams.call('chat.list', {})).chats.map(chat => chat.name), ['Olga Owner']);
});

test('nobody waits for a new list of the members where the older one will do', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  assert.equal((await teams.tell(fake.group(ANN, 'one'))).conversation.external, false);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(700_000);
  const until = Promise.withResolvers();
  fake.failures.push({ match: /pagedMembers$/, until: until.promise });
  fake.members.set(GROUP, [OWNER, ANN, BOB, EVE]);
  assert.equal((await teams.tell(fake.group(ANN, 'two'))).conversation.external, false);
  until.resolve();
  await wait('the new list', async () => (await teams.client.app.directory.members({ id: teams.events[0].conversation.id })).people.length === 4);
  assert.equal((await teams.tell(fake.group(ANN, 'three'))).conversation.external, true);
  // Nor is it forgotten when Teams gives none.
  t.mock.timers.tick(700_000);
  fake.failures.push({ match: /pagedMembers$/, status: 403 });
  for (const words of ['four', 'five']) assert.equal((await teams.tell(fake.group(ANN, words))).conversation.external, true);
});

test('groups and channels can be read back where the app may read them', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const said = (id, who, content, more = {}) => ({ id, messageType: 'message', createdDateTime: new Date(Number(id)).toISOString(), from: { user: { id: who.aadObjectId, displayName: who.name } }, body: { contentType: 'html', content }, attachments: [], ...more });
  const { conversation: { id: group } } = await teams.tell(fake.group(ANN, 'new'));
  fake.graph.set(`graph/chats/${GROUP}/messages`, { value: [said('1780000002000', BOB, '<p>older <b>thing</b></p>'), { ...said('1780000001000', BOB, ''), messageType: 'systemEventMessage' },
    { ...said('1780000000000', BOB, '<p>from a bot</p>'), from: { application: { id: 'eeeeeeee-0000-4000-8000-000000000001', displayName: 'Deploys' } } }] });
  const { messages } = await teams.call('chat.messages', { chat_id: group, limit: 10 });
  assert.deepEqual(messages.map(row => [row.content, row.sender.name, row.sender.type]), [['new', 'Ann Lee', 'user'], ['older **thing**', 'Bob Ray', 'user'], ['from a bot', 'Deploys', 'bot']]);
  const find = async range => (await teams.call('message.search', { query: 'OLDER', ...range })).messages.map(row => row.chat_id);
  const time = at => new Date(at).toISOString().replace('.000', '');
  assert.deepEqual([await find(), await find({ start: time(1780000002000), end: time(1780000002000) })], [[group], [group]]);
  assert.deepEqual([await find({ start: time(1780000003000) }), await find({ end: time(1780000001000) })], [[], []]);

  const { conversation: { id: channel } } = await teams.tell(fake.channel(ANN, 'hi'));
  const base = `graph/teams/${DIRECTORY}/channels/${CHANNEL}/messages`;
  const root = said('1780000010000', ANN, '<p>see the file <attachment id="f1"></attachment></p>', { subject: 'Orders', attachments: [{ id: 'f1', contentType: 'reference', contentUrl: 'https://contoso.sharepoint.com/a.xlsx', name: 'a.xlsx' }] });
  const old = said('1770000000000', ANN, '<p>long ago</p>');
  fake.graph.set(base, { value: [root, old], '@odata.nextLink': 'https://graph.example/next' });
  const read = await teams.call('chat.messages', { chat_id: channel, limit: 5 });
  assert.deepEqual(fake.calls.at(-1).query, { $top: '5' });
  assert.deepEqual(read.messages.map(row => row.content), ['hi', '**Orders** ⏎ see the file ⏎ [file: a.xlsx] [attachment type=file id=1]', 'long ago']);
  // Each post starts a thread, and what stands under it is found there.
  assert.deepEqual(read.messages.map(row => row.thread_id), read.messages.map(row => row.message_id));
  assert.equal(read.has_more, true);
  const [, post] = read.messages;
  await assert.rejects(teams.call('message.media', { message_id: post.message_id }), /Files\.Read\.All/);
  const replies = [said('1780000012000', BOB, 'later', { replyToId: root.id }), said('1780000011000', BOB, '<p>seen</p>', { replyToId: root.id })];
  fake.graph.set(`${base}/${root.id}`, root).set(`${base}/${root.id}/replies`, { value: replies });
  const thread = await teams.call('thread.messages', { thread_id: post.message_id });
  assert.deepEqual(thread.messages.map(row => row.content).slice(1), ['seen', 'later']);
  assert.deepEqual([thread.has_more, thread.messages[1].thread_id], [false, post.message_id]);
  assert.equal((await teams.call('chat.messages', { chat_id: channel })).messages.length, 3);
});

test('a thread is given even where its first message cannot be had', async t => {
  const teams = await open(t);
  const reply = await teams.tell(teams.teams.channel(BOB, 'and mine?', { root: '1789999999000' }));
  const { messages } = await teams.call('thread.messages', { thread_id: reply.conversation.thread_id });
  assert.deepEqual(messages.map(row => row.content), ['and mine?']);
  await assert.rejects(teams.call('thread.messages', { thread_id: reply.conversation.thread_id.replace(/\d+$/, '1789999998000') }), /No such Teams message here/);
});

test('an answer is never longer than Core takes', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const post = fake.channel(ANN, 'first', { mention: [BOT] });
  const first = await teams.tell(post);
  let group;
  for (const letter of 'ABCDEFGHIJKL') {
    await teams.tell(fake.channel(BOB, letter + '你好世界'.repeat(7500), { root: post.id }));
    group = (await teams.tell(fake.group(BOB, letter + '你好世界'.repeat(7500)))).conversation.id;
  }
  const latest = await teams.call('chat.messages', { chat_id: group });
  const found = await teams.call('message.search', { query: '世界', chat_id: group });
  const thread = await teams.call('thread.messages', { thread_id: first.message.id });
  for (const answer of [latest, found, thread]) {
    assert.ok(Buffer.byteLength(JSON.stringify(answer)) < 950_000);
    assert.equal(answer.has_more, true);
  }
  const begin = answer => answer.messages.map(row => row.content.slice(0, 1)).join('');
  assert.deepEqual([latest, found, thread].map(begin), ['LKJIHGFED', 'LKJIHGFED', '@DEFGHIJKL']);
});

test('without the right to read, history is what the bot has seen', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const { conversation: { id } } = await teams.tell(fake.group(ANN, 'one'));
  for (let times = 0; times < 2; times += 1) assert.equal((await teams.call('chat.messages', { chat_id: id })).messages.length, 1);
  assert.equal(fake.calls.filter(call => call.path.startsWith('graph/')).length, 1);
  const dm = await teams.tell(fake.dm(ANN, 'private'));
  await teams.call('chat.messages', { chat_id: dm.conversation.id });
  assert.equal(fake.calls.filter(call => call.path.startsWith('graph/')).length, 1);
});

test('lists chats and the people in them', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  await teams.tell(fake.dm(EVE, 'hi'));
  await teams.tell(fake.group(ANN, 'hi'));
  await teams.tell(fake.channel(ANN, 'hi'));
  const { chats } = await teams.call('chat.list', {});
  assert.deepEqual(chats.map(({ name, chat_type: type, external }) => [name, type, external]), [
    ['Sales / Orders', 'group', undefined], ['Olga Owner, Ann Lee, Bob Ray', 'group', undefined], ['Eve owner 1 x', 'p2p', true], ['Olga Owner', 'p2p', false], ['Sales / General', 'group', undefined],
  ]);
  assert.deepEqual((await teams.call('chat.list', { query: 'general' })).chats.map(chat => chat.name), ['Sales / General']);
  const { members, has_more: more } = await teams.call('chat.members.list', { chat_id: chats[1].chat_id });
  assert.deepEqual(members.map(one => [one.user_id, one.name, one.is_self]), [[BOT.id, 'Nova', true], [OWNER.aadObjectId, 'Olga Owner', false], [ANN.aadObjectId, 'Ann Lee', false], [BOB.aadObjectId, 'Bob Ray', false]]);
  assert.equal(more, false);
});

test('who comes, goes and renames is told as context', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const like = fake.group(ANN, '');
  const joined = await teams.tell(fake.event('conversationUpdate', like, ANN, { membersAdded: [{ id: BOB.id, aadObjectId: BOB.aadObjectId }] }));
  assert.deepEqual([joined.content.text, joined.message.type, joined.data, joined.actor.name], ['[Bob Ray joined]', 'notice', { context_only: true }, 'Bob Ray']);
  const renamed = await teams.tell(fake.event('conversationUpdate', like, ANN, { topicName: 'Launch' }));
  assert.equal(renamed.content.text, '[renamed the chat to "Launch"]');
  assert.equal((await teams.call('chat.list', { query: 'launch' })).chats.length, 1);
  const added = await teams.tell(fake.event('installationUpdate', fake.channel(ANN, ''), ANN, { action: 'add' }));
  assert.equal(added.content.text, '[added this app to "Sales / Orders"]');
  await teams.call('chat.list', {});
  const gone = await teams.tell(fake.event('installationUpdate', fake.channel(ANN, ''), ANN, { action: 'remove' }));
  assert.equal(gone.content.text, '[removed this app from here]');
  assert.deepEqual((await teams.call('chat.list', { query: 'sales' })).chats, []);
  fake.failures.push({ match: /activities$/, status: 403, code: 'BotNotInConversationRoster', message: 'x' });
  await assert.rejects(teams.call('message.send', { chat_id: gone.conversation.id, content: text('x') }), /The app is not in this chat/);
  // In a private chat every line calls the agent, so nothing is said there.
  assert.deepEqual(await teams.tell(fake.event('installationUpdate', fake.dm(ANN, ''), ANN, { action: 'add' }), 0), []);
});

test('an app that is updated stays where it is, and comes back with all channels of a team', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const names = async () => (await teams.call('chat.list', {})).chats.map(chat => chat.name).sort();
  const own = (who, action) => fake.event('installationUpdate', fake.dm(who, ''), who, { action });
  await teams.tell(fake.dm(ANN, 'hi'));
  await teams.tell(own(ANN, 'upgrade'), 0);
  assert.deepEqual(await names(), ['Ann Lee', 'Olga Owner']);
  await teams.tell(own(ANN, 'remove-upgrade'), 0);
  assert.deepEqual(await names(), ['Olga Owner']);

  const like = fake.channel(ANN, '');
  const leave = more => fake.event('conversationUpdate', like, ANN, more);
  await teams.tell(fake.channel(ANN, 'hi'));
  const all = ['Olga Owner', 'Sales / General', 'Sales / Orders'];
  assert.deepEqual(await names(), all);
  // One channel goes alone, and the others with their team.
  await teams.tell(leave({ channelData: { eventType: 'channelDeleted' } }), 0);
  assert.deepEqual(await names(), ['Olga Owner', 'Sales / General']);
  for (const gone of [{ membersRemoved: [{ id: BOT.id }], channelData: { eventType: 'teamMemberRemoved' } }, { channelData: { eventType: 'teamDeleted' } }]) {
    await teams.tell(leave(gone), 0);
    assert.deepEqual(await names(), ['Olga Owner']);
    await teams.tell(fake.event('installationUpdate', like, ANN, { action: 'add' }));
    assert.deepEqual(await names(), all);
  }
});

test('the working sign shows typing and goes away', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const event = await teams.tell(fake.dm(ANN, 'hi'));
  const { reaction_id: id } = await teams.call('message.react', { message_id: event.message.id, emoji_type: 'OnIt' });
  await wait('typing', () => fake.sent('typing').length === 1);
  await teams.call('message.reaction.delete', { message_id: event.message.id, reaction_id: id });
  const reactions = fake.calls.filter(call => call.path.includes('/reactions/'));
  const native = event.message.id.split(':')[1];
  assert.deepEqual(reactions.map(call => `${call.method} ${call.path}`), ['PUT', 'DELETE'].map(method => `${method} service/v3/conversations/a:${ANN.aadObjectId}/activities/${native}/reactions/1f440_eyes`));
  // The eyes that mean it is being worked on go, those that are an answer stay.
  const made = () => fake.calls.filter(call => call.path.includes('/reactions/')).map(call => call.method).join();
  const react = async type => (await teams.call('message.react', { message_id: event.message.id, emoji_type: type })).reaction_id;
  const remove = reaction => teams.call('message.reaction.delete', { message_id: event.message.id, reaction_id: reaction });
  const working = await react('OnIt');
  const eyes = await react('EYES');
  await remove(working);
  assert.equal(made(), 'PUT,DELETE,PUT');
  await remove(eyes);
  assert.equal(made(), 'PUT,DELETE,PUT,DELETE');
  // Where a reaction is refused, "typing" alone has to do.
  const shown = fake.sent('typing').length;
  fake.failures.push({ match: /\/reactions\//, status: 403, code: 'Forbidden', message: 'x' }, { match: /\/reactions\//, status: 403, code: 'Forbidden', message: 'no' });
  const sign = await react('OnIt');
  await wait('typing', () => fake.sent('typing').length > shown);
  await remove(sign);
  assert.equal(made(), 'PUT,DELETE,PUT,DELETE,PUT');
  await assert.rejects(react('HEART'), /Teams refused this: no/);

  const post = await teams.tell(fake.channel(ANN, 'hi', { mention: [BOT] }));
  await teams.call('message.react', { message_id: post.message.id, emoji_type: 'thumbsup' });
  const inChannel = post.message.id.split(':')[1];
  assert.equal(fake.calls.at(-1).path, `service/v3/conversations/${CHANNEL};messageid=${inChannel}/activities/${inChannel}/reactions/like`);
});

test('reactions on one message wait for each other', async t => {
  const teams = await open(t);
  const { teams: fake } = teams;
  const { message: { id } } = await teams.tell(fake.dm(ANN, 'please'));
  const react = name => teams.call('message.react', { message_id: id, emoji_type: name });
  const remove = name => teams.call('message.reaction.delete', { message_id: id, reaction_id: name });
  const refuse = () => fake.failures.push({ match: /\/reactions\//, status: 403, code: 'Forbidden', message: 'no' });
  const made = () => fake.calls.splice(0).filter(call => call.path.includes('/reactions/')).map(call => `${call.method} ${call.path.split('/').at(-1)}`);
  // Both stand for the eyes. Where the first is refused, the second has yet to put them there.
  refuse();
  await Promise.all([react('OnIt'), react('EYES')]);
  assert.deepEqual(made(), ['PUT 1f440_eyes', 'PUT 1f440_eyes']);
  // What did not work can be asked for again.
  refuse();
  await assert.rejects(remove('EYES'), /Teams refused this: no/);
  await remove('EYES');
  await remove('EYES');
  assert.deepEqual(made(), ['DELETE 1f440_eyes', 'DELETE 1f440_eyes']);
  // The agent reacts while Core takes the eyes off, and can take its own back later.
  await react('OnIt');
  await Promise.all([react('THUMBSUP'), remove('OnIt')]);
  for (const name of ['THUMBSUP', 'OnIt']) await remove(name);
  assert.deepEqual(made(), ['PUT 1f440_eyes', 'PUT like', 'DELETE 1f440_eyes', 'DELETE like']);
});

test('it shows what it is at work on, and that only', async t => {
  const teams = await open(t, { tuning: { outbound: { pace: 0, beat: 5 } } });
  const { teams: fake } = teams;
  const typing = () => fake.sent('typing').length;
  const goesOn = () => { const before = typing(); return wait('more typing', () => typing() > before + 1); };
  const ends = () => wait('the end of typing', async () => { const before = typing(); await new Promise(resolve => { setTimeout(resolve, 40); }); return typing() === before; });
  const [one, two] = [await teams.tell(fake.dm(ANN, 'first')), await teams.tell(fake.dm(ANN, 'second'))];
  const react = ({ message: { id } }, name = 'OnIt') => teams.call('message.react', { message_id: id, emoji_type: name });
  const remove = ({ message: { id } }) => teams.call('message.reaction.delete', { message_id: id, reaction_id: 'OnIt' });
  // When more is said, Core marks the new message and then takes the mark off the former one.
  await react(one);
  await react(two);
  await remove(one);
  await goesOn();
  await remove(two);
  await ends();

  // The agent can answer and react at the same time.
  await react(two);
  await Promise.all([react(two, 'THUMBSUP'), remove(two)]);
  await react(two, 'EYES');
  const marks = fake.calls.filter(call => call.method !== 'POST').slice(-4).map(call => `${call.method} ${call.path.split('/').at(-1)}`);
  assert.deepEqual([marks[0], ...marks.slice(1, 3).sort(), marks[3]], ['PUT 1f440_eyes', 'DELETE 1f440_eyes', 'PUT like', 'PUT 1f440_eyes']);
});

test('takes back its own messages only', async t => {
  const teams = await open(t);
  const event = await teams.tell(teams.teams.dm(ANN, 'hi'));
  const sent = await teams.call('message.reply', { message_id: event.message.id, content: text('wrong') });
  assert.deepEqual(await teams.call('message.retract', { message_id: sent.message_id }), { message_id: sent.message_id, retracted: true });
  assert.equal(teams.teams.calls.at(-1).method, 'DELETE');
  await teams.call('message.retract', { message_id: sent.message_id });
  assert.equal(teams.teams.calls.filter(call => call.method === 'DELETE').length, 1);
  await assert.rejects(teams.call('message.retract', { message_id: event.message.id }), /Only messages you sent/);
  assert.equal((await teams.call('chat.messages', { chat_id: sent.chat_id })).messages[0].content, '[recalled]');
});

test('what arrives while Core is away is told at the next start', async t => {
  const teams = await open(t);
  await teams.client.pause();
  await teams.teams.deliver(teams.teams.dm(ANN, 'are you there?'));
  assert.equal(teams.events.length, 0);
  await teams.client.stop();
  const again = await connector({ teams: teams.teams, state: teams.state, pair: false });
  await wait('the message', () => again.events.length === 1);
  assert.equal(again.events[0].content.text, 'are you there?');
  await again.client.stop();
});

test('nothing went wrong unnoticed', () => { assert.deepEqual(logs.filter(line => line.level !== 'info').map(({ level, message, error }) => `${level} ${message} ${error?.message}`), []); });
