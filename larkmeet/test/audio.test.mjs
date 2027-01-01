// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { spokenLength } from '../src/meeting.mjs';
import { Fillers, shape } from '../src/fillers.mjs';
import { decode, encode, MeetingAudio } from '../src/realtime.mjs';
import { parseAsrFrame, synthesize } from '../src/speech.mjs';
import { createJudge } from '../src/judge.mjs';
import { MeetingVoice, overlap, speakable, splitAt, splitSentences } from '../src/voice.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function voice(t, { seconds = 0.2, timed, fillers, slow = 0, fails = false, judge } = {}) {
  const log = { sent: [], frames: 0, clears: 0, said: [], speakers: [], fed: [] };
  let hear;
  const it = new MeetingVoice({
    speech: { speaker: 'default' }, logger, fillers, judge,
    play: (pcm) => { log.frames += 1; (log.pcm ??= []).push(pcm[0]); }, clear: () => { log.clears += 1; }, onText: (text) => log.sent.push(text),
    recognizer: ({ onText }) => { hear = onText; return { feed: (pcm) => log.fed.push(pcm), close() {} }; },
    async* synthesizer(text, { speaker, onWords }) {
      log.said.push(text);
      log.speakers.push(speaker);
      if (slow) await sleep(slow);
      if (fails) throw new Error('no voice');
      yield Buffer.alloc(seconds * 48_000);
      if (timed) onWords(timed(text));
    },
  });
  it.setSpeakable(true);
  t.after(() => it.close());
  return { it, log, hear: (kind, text) => hear(kind, text) };
}

test('a voice holds for the message that names it', async (t) => {
  const { it, log } = voice(t);
  await it.say('换个声音', 2_000, 'other');
  await it.say('换回来了', 2_000);
  assert.deepEqual(log.speakers, ['other', 'default']);
});

test('sentences said without a pause are one message', async (t) => {
  const { log, hear } = voice(t);
  hear('final', '帮我给小王');
  await sleep(200);
  hear('partial', '发个');
  await sleep(800);
  assert.deepEqual(log.sent, []);
  hear('final', '发个消息');
  await sleep(700);
  assert.deepEqual(log.sent, ['帮我给小王\n发个消息']);
});

test('a reply is spoken in real time, stops when talked over, and the next message says what was heard', async (t) => {
  const { it, log, hear } = voice(t, { seconds: 1 });
  await it.say('**发好了。**还有一件事。最后一句', 2_000);
  await sleep(400);
  assert.ok(log.frames >= 8 && log.frames <= 13, `${log.frames} frames in 0.4 s`);
  hear('final', '嗯');
  assert.equal(log.clears, 0, 'a listening noise does not interrupt');
  hear('partial', '我插一个问题');
  const { frames } = log;
  hear('final', '我插一个问题');
  assert.equal(log.clears, 1);
  await sleep(700);
  assert.equal(log.frames, frames);
  assert.deepEqual(log.sent, ['我插一个问题\n（你刚才的话刚开口就被打断了，当作完全没说：“发好了。还有一件事。最后一句”）']);
});

test('with a judge, only words meant for the bot cut it off', async (t) => {
  const asked = [];
  const judge = async (heard) => { asked.push(heard); await sleep(100); return heard.text.includes('数据库'); };
  const { it, log, hear } = voice(t, { seconds: 3, judge });
  await it.say('服务都删掉了。', 2_000);
  hear('partial', '中央新闻');
  hear('partial', '中央新闻，中央新闻小');
  hear('final', '中央新闻，中央新闻小组。');
  await sleep(900);
  assert.equal(log.clears, 0);
  assert.deepEqual(log.sent, ['中央新闻，中央新闻小组。'], 'still a message, without a note');
  assert.deepEqual(asked.map(({ text }) => text), ['中央新闻', '中央新闻，中央新闻小组。'], 'one question at a time, about the newest words');
  hear('partial', '数据库里咋');
  hear('final', '数据库里咋了');
  assert.equal(log.clears, 0);
  await sleep(150);
  assert.equal(log.clears, 1);
  assert.deepEqual([asked[2].saying, asked[2].recent], ['服务都删掉了。', ['中央新闻，中央新闻小组。']]);
  await sleep(700);
  assert.match(log.sent[1], /^数据库里咋了\n（你刚才的话/);
});

test('the message waits for a slow verdict; a failed one and a plain stop cut off', async (t) => {
  const slow = voice(t, { seconds: 3, judge: () => sleep(900, true) });
  await slow.it.say('服务都删掉了。', 2_000);
  slow.hear('final', '先说数据库');
  await sleep(800);
  assert.deepEqual(slow.log.sent, []);
  await sleep(1_100);
  assert.match(slow.log.sent[0], /^先说数据库\n（你刚才的话/);
  const broken = voice(t, { seconds: 3, judge: async () => { throw new Error('down'); } });
  await broken.it.say('服务都删掉了。', 2_000);
  broken.hear('partial', '先说数据库');
  await sleep(20);
  assert.equal(broken.log.clears, 1);
  const stop = voice(t, { seconds: 3, judge: async () => false });
  await stop.it.say('服务都删掉了。', 2_000);
  stop.hear('partial', '停');
  assert.equal(stop.log.clears, 0);
  stop.hear('final', '停。');
  assert.equal(stop.log.clears, 1);
});

test('noise during the filler does not hold the reply back', async (t) => {
  const { it, log, hear } = voice(t, { fillers: FILLER, slow: 300, judge: async () => false });
  hear('final', '现在几点了');
  await sleep(650);
  const said = it.say('现在下午一点半', 2_000);
  await sleep(100);
  hear('partial', '中央新闻小组');
  await said;
  await sleep(250);
  assert.ok(log.pcm.includes(0));
  assert.equal(log.clears, 0);
});

test('the judge asks for yes or no, and anything else is an error', async () => {
  let request;
  const judge = (content, status = 200) => createJudge({ apiKey: 'ark', name: 'Nova', fetchImpl: async (url, init) => {
    request = { url, ...init, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });
  } })({ text: '数据库咋了', saying: '删掉了', recent: [] });
  assert.equal(await judge('是'), true);
  assert.equal(request.headers.authorization, 'Bearer ark');
  assert.equal(request.body.thinking.type, 'disabled');
  assert.match(request.body.messages[1].content, /删掉了[\s\S]*数据库咋了/);
  assert.equal(await judge('否。'), false);
  await assert.rejects(judge(''));
  await assert.rejects(judge('是', 500));
});

test('where speech broke off comes from the word times, across sentences', async (t) => {
  // Every character takes 1 s: the first sentence is 4 s.
  const timed = (text) => [{ text, words: [...text].map((word, index) => ({ word, endTime: index + 1 })) }];
  const { it, log, hear } = voice(t, { seconds: 4, timed });
  await it.say('发好了。还有一件事。', 2_000);
  await sleep(5_500);
  hear('final', '等一下先说别的');
  await sleep(700);
  const [, heard, rest] = /听到的是“(.*)”，没念出来的是“(.*)”/.exec(log.sent[0]);
  assert.equal(heard + rest, '发好了。还有一件事。');
  assert.equal(heard, '发好了。还');
});

test('cut off within three seconds, a reply counts as not said at all', async (t) => {
  const timed = (text) => [{ text, words: [...text].map((word, index) => ({ word, endTime: (index + 1) / 2 })) }];
  for (const [ms, note] of [[2_600, /当作完全没说：“一二三四五六七八九十”/], [3_300, /听到的是“一二三四五六”，没念出来的是“七八九十”/]]) {
    const { it, log, hear } = voice(t, { seconds: 5, timed });
    await it.say('一二三四五六七八九十', 2_000);
    await sleep(ms);
    hear('final', '等一下先说别的');
    await sleep(700);
    assert.match(log.sent[0], note);
  }
});

test('an interruption after the last word is not reported', async (t) => {
  const timed = (text) => [{ text, words: [{ word: text, endTime: 0.1 }] }];
  const { it, log, hear } = voice(t, { seconds: 1, timed });
  await it.say('发好了', 2_000);
  await sleep(300);
  hear('final', '那下一个问题');
  await sleep(700);
  assert.deepEqual([log.sent, log.clears], [['那下一个问题'], 1]);
});

test('a sentence splits at a time by its words as read out', () => {
  const timed = [{ text: '用 OpenViking 零点五 吧. ', words: [['用', 0.2], ['OpenViking', 1], ['零', 1.3], ['点', 1.5], ['五', 1.7], ['吧', 1.9], ['.', 1.9]] },
    { text: '明天发版', words: [['明天', 2.4], ['发版', 2.8]] }]
    .map(({ text, words }) => ({ text, words: words.map(([word, endTime]) => ({ word, endTime })) }));
  assert.deepEqual(splitAt('', timed, 1.6), ['用 OpenViking 零点', '五 吧. 明天发版']);
  assert.deepEqual(splitAt('', timed, 2.5), ['用 OpenViking 零点五 吧. 明天', '发版']);
  assert.deepEqual(splitAt('还没有时间戳的时候', [], 0.5), ['还没', '有时间戳的时候']);
});

// 0.4 s of ones; the replies are zeros.
const FILLER = { pick: () => ({ text: '嗯，我看看啊。', pcm: Buffer.alloc(19_200, 1) }) };

test('a filler is said while the reply is synthesized, and the reply follows it', async (t) => {
  const { it, log, hear } = voice(t, { fillers: FILLER, slow: 300 });
  hear('final', '现在几点了');
  await sleep(650);
  const said = it.say('现在下午一点半', 2_000);
  await sleep(120);
  assert.ok(log.frames >= 2, 'heard before synthesis answers');
  await said;
  await sleep(250);
  assert.deepEqual(log.pcm, [...Array(10).fill(1), ...Array(5).fill(0)]);
  hear('final', '嗯我看看啊');
  await sleep(700);
  assert.deepEqual(log.sent, ['现在几点了'], 'its echo is not a message');
});

test('no filler when nobody waits for the reply, or for one of a few words', async (t) => {
  const { it, log, hear } = voice(t, { fillers: FILLER });
  await it.say('刚才那件事办好了', 2_000);
  hear('final', '你在吗');
  await it.say('在', 2_000);
  assert.ok(!log.pcm.includes(1));
});

test('no filler after words the reply does not answer: the agent has not thought about them', async (t) => {
  const { it, log, hear } = voice(t, { fillers: FILLER });
  hear('final', '现在几点了');
  await sleep(650);
  hear('partial', '其实我是说');
  const said = it.say('现在下午一点半', 3_000);
  await sleep(200);
  hear('final', '其实我是说明天');
  await said;
  assert.ok(log.pcm.length && !log.pcm.includes(1), 'still unfinished when the reply came');
  await sleep(900);
  const late = it.say('明天是周一', 3_000);
  await late;
  assert.ok(log.pcm.includes(1), 'their words have reached the agent since');
});

test('cut off during the filler, the reply counts as not said; without a reply it is an error', async (t) => {
  const { it, log, hear } = voice(t, { fillers: FILLER, slow: 1_000 });
  hear('final', '现在几点了');
  await sleep(650);
  const said = it.say('现在下午一点半', 3_000);
  await sleep(150);
  hear('final', '算了先说别的');
  await said;
  await sleep(700);
  assert.match(log.sent.at(-1), /^算了先说别的\n（.*当作完全没说：“现在下午一点半”）$/);
  assert.equal(log.clears, 1);
  const broken = voice(t, { fillers: FILLER, fails: true });
  broken.hear('final', '现在几点了');
  await assert.rejects(broken.it.say('现在下午一点半', 3_000), { code: 'not_sent', message: /no voice/ });
});

test('fillers are made once per voice, and not repeated in a row', async () => {
  const made = [];
  const fillers = new Fillers({ speech: {}, logger, texts: ['嗯', '啊', '好'], neutral: ['嗯', '啊'], async* synthesizer(text, { speaker }) {
    made.push(speaker + text);
    yield Buffer.concat([Buffer.alloc(48_000), Buffer.alloc(4_800, 0x20), Buffer.alloc(48_000)]);
  } });
  await fillers.load('a');
  await fillers.load('a');
  assert.equal(fillers.pick('b'), null, 'another voice has none yet');
  await sleep(10);
  assert.deepEqual(made, ['a嗯', 'a啊', 'a好', 'b嗯', 'b啊', 'b好']);
  const picks = Array.from({ length: 6 }, () => fillers.pick('a').text);
  assert.ok(picks.every((text, index) => text !== picks[index - 1] && text !== '好'), 'only neutral ones without a name');
  assert.deepEqual(['好', '好', '没有'].map((name) => fillers.pick('a', name)?.text), ['好', '好', undefined]);
});

test('a filler is as loud as a reply and ends in a pause', () => {
  const tone = (level) => Buffer.from(Int16Array.from({ length: 2_400 }, (_, index) => (index % 2 ? level : -level)).buffer);
  const silence = Buffer.alloc(48_000);
  for (const level of [1_200, 4_800]) {
    const pcm = shape(Buffer.concat([silence, tone(level), silence]));
    assert.equal(pcm.length, 960 + 4_800 + 19_200);
    assert.equal(Math.abs(pcm.readInt16LE(2_000)), 2_400);
    assert.ok(pcm.subarray(-19_200).every((byte) => byte === 0));
  }
  assert.equal(shape(Buffer.alloc(100)).length, 0);
});

test('its own voice from a loudspeaker is not a message', async (t) => {
  const { it, log, hear } = voice(t, { seconds: 1 });
  await it.say('下周三发版，小王负责。', 2_000);
  hear('final', '下周三发版小王付责');
  await sleep(700);
  assert.deepEqual([log.sent, log.clears], [[], 0]);
});

test('what nobody could hear is an error', async (t) => {
  const { it, log, hear } = voice(t);
  hear('partial', '一直在说');
  const talking = setInterval(() => hear('partial', `一直在说${Math.random()}`), 50);
  t.after(() => clearInterval(talking));
  await assert.rejects(it.say('结果', 300), { code: 'not_sent', message: /no gap/ });
  clearInterval(talking);
  it.setSpeakable(false, 'no_permission');
  it.lastVoice = -Infinity;
  await assert.rejects(it.say('结果', 300), { code: 'not_sent', message: /does not let agents speak/ });
  assert.equal(log.frames, 0);
});

test('meeting audio reaches the recognizer at 16 kHz, across uneven chunks', (t) => {
  const { it, log } = voice(t);
  const pcm = Buffer.alloc(12);
  [100, 200, 400, -100, -200, -400].forEach((sample, index) => pcm.writeInt16LE(sample, index * 2));
  it.hear(pcm.subarray(0, 7));
  it.hear(pcm.subarray(7));
  const heard = Buffer.concat(log.fed);
  assert.deepEqual([0, 2, 4, 6].map((at) => heard.readInt16LE(at)), [100, 300, -100, -300]);
});

test('text helpers', () => {
  assert.deepEqual(splitSentences('用 seed-2.0，快 3.5 倍。好吗？\n'), ['用 seed-2.0，快 3.5 倍。', '好吗？']);
  assert.equal(speakable('看[文档](https://a.b/c) `x` https://a.b 🎉'), '看文档 x 链接');
  assert.equal(overlap('下周三发版', '好的下周三发版吧'), 5);
  assert.equal(overlap('我想问个别的', '下周三发版'), 0);
  assert.equal(spokenLength('用 OpenViking 0.5 吧'), 5);
});

class FakeSocket extends EventTarget {
  readyState = 1;
  sent = [];
  constructor(url) { super(); FakeSocket.last = this; this.url = url; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
  send(data) {
    const frame = decode(data);
    const event = decode(frame[8]);
    this.sent.push({ frame, event, type: event[1].toString() });
    if (this.sent.length === 1) this.receive([[1, 'session.created'], [3, 7_000_000_000_000_000_001n]]);
  }
  receive(fields, frameType = 0) {
    this.dispatchEvent(new MessageEvent('message', { data: new Uint8Array(encode([[8, encode(fields)], [12, frameType]])).buffer }));
  }
  close() { if (this.readyState === 1) { this.readyState = 3; this.dispatchEvent(new Event('close')); } }
}

test('meeting audio: session, both directions, permission, and being replaced', async () => {
  const heard = [];
  const states = [];
  const audio = new MeetingAudio({ WebSocketImpl: FakeSocket, onAudio: (pcm) => heard.push(pcm.toString()),
    onSpeakable: (...state) => states.push(state) });
  await audio.connect('wss://meeting');
  const socket = FakeSocket.last;
  socket.receive([[1, 'audio.downstream.delta'], [20, encode([[6, 'ping']])]], 1);
  socket.receive([[1, 'audio.downstream.delta'], [20, encode([[6, 'pcm']])]]);
  socket.receive([[1, 'session.upstream_state.changed'], [31, encode([[2, 1]])]]);
  audio.play(Buffer.from('voice'));
  audio.clear();
  const [create, play, clear] = socket.sent;
  assert.deepEqual([create.type, play.type, clear.type], ['session.create', 'audio.upstream.append', 'audio.upstream.clear']);
  assert.equal(play.event[3], 7_000_000_000_000_000_001n);
  assert.equal(decode(play.event[11])[1].toString(), 'voice');
  assert.ok(play.frame[11] && play.frame[2] === 0n, 'empty required fields are on the wire');
  socket.receive([[1, 'session.upstream_state.changed'], [31, encode([[2, 0], [3, 'no_permission']])]]);
  socket.receive([[1, 'error'], [90, encode([[2, 4500], [3, 'taken over']])]]);
  assert.deepEqual(await audio.closed, { reason: 'error 4500: taken over', replaced: true });
  assert.deepEqual(heard, ['pcm']);
  assert.deepEqual(states.slice(0, 2), [[true, ''], [false, 'no_permission']]);
});

test('speech frames', async () => {
  const frame = (type, words, body) => {
    const payload = gzipSync(JSON.stringify(body));
    const head = Buffer.alloc(4 + 4 * words + 4);
    head.set([0x11, (type << 4) | (type === 9 ? 1 : 0), 0x11]);
    head.writeUInt32BE(1234, 4);
    head.writeUInt32BE(payload.length, 4 + 4 * words);
    return Buffer.concat([head, payload]);
  };
  assert.deepEqual(parseAsrFrame(frame(9, 1, { result: { text: '好' } })), { result: { text: '好' } });
  assert.match(parseAsrFrame(frame(15, 1, { error: 'no quota' })).error, /1234.*no quota/);
  const calls = [];
  const lines = [['{"code":45000292,"message":"busy"}\n'], ['{"code":0,"da', 'ta":"cGNt"}\n{"code":20000000}']];
  const fetchImpl = async (url, options) => { calls.push(options); return new Response(ReadableStream.from(lines.shift().map((line) => Buffer.from(line)))); };
  const pcm = [];
  for await (const chunk of synthesize('好', { apiKey: 'k', speaker: 'zh_male_liufei_uranus_bigtts', fetchImpl })) pcm.push(chunk.toString());
  assert.deepEqual([pcm, calls.length], [['pcm'], 2]);
});

test('a 3.0 voice, the default, is synthesized through the 3.0 API', async () => {
  const urls = [];
  const replies = [[429, 'busy'], [200, '{"event":"ready"}\n{"event":"audio","audio":"cGNt"}\n{"event":"alignment","text":"好","words":[{"word":"好","endTime":0.2}]}\n{"event":"final","is_final":true}\n'], [200, '{"event":"error","error":{"code":"x","message":"bad voice"}}\n']];
  const fetchImpl = async (url) => { urls.push(url); const [status, body] = replies.shift(); return new Response(body, { status }); };
  const pcm = [];
  let words;
  for await (const chunk of synthesize('好', { apiKey: 'k', fetchImpl, onWords: (parts) => { words = parts; } })) pcm.push(chunk.toString());
  assert.deepEqual([pcm, urls.length, words], [['pcm'], 2, [{ event: 'alignment', text: '好', words: [{ word: '好', endTime: 0.2 }] }]]);
  assert.match(urls[1], /text-to-speech\/multi_male_yangguangqingnian_v3_uranus_bigtts\/streaming$/);
  await assert.rejects(synthesize('好', { apiKey: 'k', fetchImpl }).next(), /bad voice/);
});
