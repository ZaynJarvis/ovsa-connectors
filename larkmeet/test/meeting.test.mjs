// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
// Adapted from #9953 for the independent connector on 2026-12-31.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { directions, LarkMeetingClient, Room } from '../src/meeting.mjs';
import { connectFeishu, Feishu, fromEnv, LarkCliFeishu } from '../src/feishu.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const OWNER = { id: 'ou_owner', user_type: 1, status: 2 };
const GUEST = { id: 'ou_guest', user_type: 1, status: 2, is_external: true };
const BOT = { id: 'ou_bot', user_type: 10, status: 2 };

async function meeting(t) {
  const world = { meetings: [{ meeting_id: 'm1' }], people: [OWNER, BOT], events: [], said: [], counts: 0 };
  const api = {
    active: async () => world.meetings.map(item => item.meeting_id),
    participants: async () => { world.counts++; await world.slow; return world.people; },
    endpoint: async () => 'wss://meeting',
  };
  const client = new LarkMeetingClient({ ownerId: OWNER.id, name: 'Fern', speechKey: 'k', speaker: 'v',
    aliases: ['Burn'], prefetch: true }, logger, {
    api,
    createVoice: (options) => { Object.assign(world, options); return { hear() {}, setSpeakable() {}, close() {}, say: async (text, within, voice, opener) => { world.said.push(text); world.spoken = { voice, opener }; } }; },
    createAudio: () => { const end = Promise.withResolvers(); return { connect: async () => {}, closed: end.promise, close: () => end.resolve({ reason: 'closed' }) }; },
    createFillers: ({ speech }) => ({ load: async (speaker) => { world.prepared = [speech.apiKey, speaker]; } }),
  });
  world.client = client;
  world.hear = async (text, note = '') => { world.onVoice(); await sleep(10); world.onText(`${text}${note}`, text); return world.events.at(-1); };
  world.send = (chat, text = '发了') => client.sendMessage({ chat_id: chat, content: { type: 'markdown', text } });
  await client.preflight();
  client.startSubscription((line) => world.events.push(JSON.parse(line)));
  await sleep(20);
  t.after(() => client.stop());
  return world;
}

test('speech is the owner\'s only while the owner is alone in the meeting', async (t) => {
  const world = await meeting(t);
  const alone = await world.hear('/new 发消息给小王');
  assert.deepEqual([alone.actor.id, alone.conversation.type, alone.content.text], ['ou_owner', 'p2p', 'new 发消息给小王']);
  world.people = [OWNER, GUEST, BOT];
  const room = await world.hear('Burn，发消息给小王');
  assert.notEqual(room.actor.id, 'ou_owner');
  assert.deepEqual([room.conversation.type, room.conversation.external, room.data], ['group', true, { addressed: true }]);
  assert.deepEqual((await world.hear('burning 的事')).data, {});
  const noted = await world.hear('中央新闻', '\n（这是你说话时听到的，你还在说：“我是 Fern”）');
  assert.match(noted.content.text, /我是 Fern/);
  assert.deepEqual(noted.data, {}, 'its own words do not call it');
  world.people = [OWNER, BOT]; // the guest left this very second
  assert.equal((await world.hear('发消息给小王')).conversation.type, 'group');
  const unknown = new Room('ou_owner');
  unknown.update([]);
  assert.equal(unknown.private, false);
});

test('a message does not wait for the headcount; the last one says whose it is', async (t) => {
  const world = await meeting(t);
  const { promise, resolve } = Promise.withResolvers();
  world.slow = promise;
  world.people = [OWNER, GUEST, BOT];
  assert.equal((await world.hear('在吗')).conversation.type, 'p2p');
  resolve();
  await sleep(10);
  assert.equal((await world.hear('在吗')).conversation.type, 'group');
});

test('send and reply stay available after attendance changes, even without a new mention', async t => {
  const world = await meeting(t);
  assert.deepEqual(world.prepared, ['k', 'v']);
  const prior = await world.hear('在吗');
  assert.equal(prior.conversation.type, 'p2p');
  world.people = [OWNER, GUEST, BOT];
  const group = await world.hear('换个话题');
  assert.equal(group.conversation.type, 'group');
  assert.deepEqual(group.data, {});
  assert.equal(group.connector, 'larkmeet');
  const counts = world.counts;
  await world.send('m1:owner', '有人来了也说');
  await world.client.replyMessage({ message_id: prior.id, content: { text: '大家好' } });
  await world.send('m1:room', '可以继续'.repeat(40));
  assert.equal(world.counts, counts);
  assert.deepEqual(world.said, ['有人来了也说', '大家好', '可以继续'.repeat(40)]);
  await assert.rejects(world.send('m2:room'), { code: 'not_sent', message: /over/ });
  await assert.rejects(world.send('owner'), { code: 'not_sent' });
});

test('how a message is spoken stands before its words and is not read out', async t => {
  const world = await meeting(t);
  await world.send('m1:owner', '[voice: zh_male_liufei] [opener: 我看看啊。 | 专注]\n昨天的构建过了。');
  assert.deepEqual([world.said, world.spoken], [['昨天的构建过了。'], { voice: 'zh_male_liufei', opener: { text: '我看看啊。', tone: '专注' } }]);
  assert.deepEqual(directions('[opener: 嗯] [voice: a/b] 好'), { text: '好', voice: undefined, opener: { text: '嗯', tone: undefined } });
  assert.deepEqual(directions('[1] 先看这个').text, '[1] 先看这个');
});

test('separate calls may be active together', async t => {
  const world = await meeting(t);
  world.meetings.push({meeting_id:'m2'});
  clearTimeout(world.client.timer);
  await world.client.poll();
  assert.equal(world.client.calls.size, 2);
  assert.equal((await world.send('m2:room', '第二场')).chat_id, 'm2:room');
});

test('the audio is let go when the meeting is no longer shared with the owner', async (t) => {
  const world = await meeting(t);
  world.meetings = [];
  for (let polls = 0; polls < 2; polls += 1) { clearTimeout(world.client.timer); await world.client.poll(); }
  assert.equal(world.client.calls.size, 0);
});

const cfg = { name: 'Nova', appId: 'cli_demo', ownerId: 'ou_demo', appSecret: 'placeholder',
  speechKey: 'placeholder' };

test('the bot uses a tenant token for active calls, never the speech key or a user login', async () => {
  const seen = [], answers = [{ tenant_access_token:'mock', expire: 3600 },
    { data: { meetings:[{meeting_id:'101'}] } }, { data:{websocket_url:'wss://example.invalid'} }];
  const api = new Feishu({ ...cfg, speechKey: 'voice-only' }, async (url, init) => {
    seen.push({ url, init }); return Response.json({ code: 0, ...answers.shift() });
  });
  assert.deepEqual(await api.active(), ['101']);
  assert.equal(await api.endpoint('101'), 'wss://example.invalid');
  assert.match(seen[1].url, /user_active_meeting\?user_id=ou_demo/);
  assert.equal(seen[2].init.headers.Authorization, 'Bearer mock');
  assert.equal(JSON.stringify(seen).includes('voice-only'), false);
  assert.equal(seen.length, 3);
});

test('missing ENV, permission failures and non-TLS endpoints are refused', async () => {
  assert.throws(() => fromEnv({}));
  const api = new Feishu(cfg, async () => Response.json({ code: 1 }));
  await assert.rejects(api.active());
  api.get = async () => ({ url: 'ws://example.invalid' });
  await assert.rejects(api.endpoint('101'));
});

test('with a lark-cli profile the same routes are asked through it, without an app secret', async () => {
  const env = { LARKMEET_NAME: 'Nova', LARKMEET_OWNER_OPEN_ID: 'ou_demo', OV_SUPERAGENT_VOLC_SPEECH_API_KEY: 'k', LARKMEET_LARK_PROFILE: 'superagent-demo', LARKMEET_LARK_CLI: '/bin/lark-cli' };
  const config = fromEnv(env);
  assert.ok(connectFeishu(config) instanceof LarkCliFeishu);
  const seen = [];
  let answer = { ok: true, data: { meetings: [{ meeting_id: '101' }] } };
  const api = new LarkCliFeishu(config, async (...call) => { seen.push(call); return { stdout: JSON.stringify(answer) }; });
  assert.deepEqual(await api.active(), ['101']);
  assert.equal(seen[0][0], '/bin/lark-cli');
  assert.deepEqual(seen[0][1].slice(0, 7), ['--profile', 'superagent-demo', 'api', 'GET', '/open-apis/vc/v1/bots/user_active_meeting', '--params', '{"user_id":"ou_demo"}']);
  answer = { ok: false };
  await assert.rejects(api.active());
  assert.throws(() => fromEnv({ ...env, LARKMEET_LARK_PROFILE: '' }));
});
