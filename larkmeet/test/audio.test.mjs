// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { Fillers, pauseAfter, pitch, shape } from '../src/fillers.mjs';
import { spokenLength } from '../src/meeting.mjs';
import { decode, encode, MeetingAudio } from '../src/realtime.mjs';
import { Recognizer, parseAsrFrame, synthesize } from '../src/speech.mjs';
import { overlap } from '../src/text.mjs';
import { MeetingVoice, speakable, splitAt, splitSentences } from '../src/voice.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function voice(t, { seconds = 0.2, lead = 0, timed, fillers, slow = 0, fails = false, broken = () => false, isCalled, direct } = {}) {
  const log = { sent: [], frames: 0, clears: 0, said: [], speakers: [], fed: [] };
  let hear;
  const it = new MeetingVoice({
    speech: { speaker: 'default' }, logger, fillers, isCalled, direct,
    play: (pcm) => { log.frames += 1; (log.pcm ??= []).push(pcm[0]); (log.at ??= []).push(performance.now()); }, clear: () => { log.clears += 1; }, onText: (text) => log.sent.push(text),
    recognizer: ({ onText }) => { hear = onText; return { feed: (pcm) => log.fed.push(pcm), close() {} }; },
    async* synthesizer(text, { speaker, session, onWords }) {
      log.said.push(text);
      (log.sessions ??= []).push(session);
      log.speakers.push(speaker);
      if (slow) await sleep(slow);
      if (fails || broken(session)) throw new Error('no voice');
      yield Buffer.concat([Buffer.alloc(lead * 48), Buffer.alloc(seconds * 48_000, 2)]);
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
  await it.say('接着说', 2_000);
  assert.deepEqual(log.speakers, ['other', 'default', 'default']);
  assert.ok(log.sessions[1] === log.sessions[2] && log.sessions[0] !== log.sessions[1], 'each voice goes on from itself');
});

test('a broken synthesis session is left behind and the reply still said', async (t) => {
  let bad;
  const { it, log } = voice(t, { broken: (session) => session && session === bad });
  await it.say('第一句', 2_000);
  [bad] = log.sessions;
  await it.say('第二句。第三句', 2_000);
  await it.tail;
  await it.say('第四句', 2_000);
  assert.deepEqual(it.said, ['第四句']);
  assert.deepEqual([...log.said].sort(), ['第一句', '第三句', '第三句', '第二句。', '第二句。', '第四句'].sort());
  assert.ok(log.sessions.at(-1) && log.sessions.at(-1) !== bad, 'the next reply starts a new session');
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
  hear('partial', '等一下，我插一个问题');
  const { frames } = log;
  hear('final', '等一下，我插一个问题');
  assert.equal(log.clears, 1);
  await sleep(700);
  assert.equal(log.frames, frames);
  assert.deepEqual(log.sent, ['等一下，我插一个问题\n（你刚才的话刚开口就被打断了，当作完全没说：“发好了。还有一件事。最后一句”）']);
});

test('only a word to stop or the name cuts a reply off at once; other words go to the agent', async (t) => {
  const isCalled = (text) => text.includes('Nova');
  for (const noise of ['多一个职业，多一个选择。', '去以后，他的地址控制。', '一点金吧。', '嗯，谢谢啊。', '中央新闻，中央新闻小组。', '那俩都合了吧？']) {
    const { it, log, hear } = voice(t, { seconds: 2, isCalled });
    await it.say('服务都删掉了。', 2_000);
    hear('partial', noise.slice(0, 4));
    hear('final', noise);
    await sleep(650);
    const { frames } = log;
    await sleep(200);
    assert.ok(log.frames > frames, 'still speaking');
    assert.deepEqual([log.sent, log.clears], [[`${noise}\n（这是你说话时听到的，你还在说：“服务都删掉了。”）`], 0]);
  }
  for (const [kind, text, clears] of [['partial', '停', 0], ['final', '停车场在哪', 0], ['final', '停。', 1], ['partial', '你先停一下', 1], ['final', '好了。', 1], ['final', '好了没有啊', 0], ['partial', 'Nova，数据库', 1]]) {
    const { it, log, hear } = voice(t, { seconds: 2, isCalled });
    await it.say('服务都删掉了。', 2_000);
    hear(kind, text);
    assert.equal(log.clears, clears, text);
  }
});

test('the agent answering words heard while it speaks cuts that speech off', async (t) => {
  const { it, log, hear } = voice(t, { seconds: 2 });
  await it.say('服务都删掉了。', 2_000);
  hear('final', '那俩都合了吧？');
  await sleep(700);
  assert.equal(log.clears, 0, 'until it answers');
  await it.say('都合了', 2_000);
  assert.equal(log.clears, 1);
  assert.deepEqual(it.said, ['都合了']);
  hear('final', '等一下');
  await sleep(700);
  assert.match(log.sent[1], /^等一下\n（你刚才的话.*都合了/);
});

test('a result that answers nobody waits for the speech before it', async (t) => {
  const { it, log } = voice(t, { seconds: 0.6 });
  await it.say('服务都删掉了。', 2_000);
  await it.say('部署也好了', 3_000);
  assert.deepEqual([log.clears, log.frames >= 15], [0, true]);
});

test('noise during the filler does not hold the reply back', async (t) => {
  const { it, log, hear } = voice(t, { fillers: FILLER, slow: 300 });
  hear('final', '现在几点了');
  await sleep(650);
  const said = it.say('现在下午一点半', 2_000);
  await sleep(100);
  hear('partial', '中央新闻小组');
  await said;
  await sleep(250);
  assert.ok(log.pcm.includes(2));
  assert.equal(log.clears, 0);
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
  hear('final', '停一下，下一个问题');
  await sleep(700);
  assert.deepEqual([log.sent, log.clears], [['停一下，下一个问题'], 1]);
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
  await it.tail;
  assert.deepEqual(log.pcm, [...Array(10).fill(1), ...Array(5).fill(2)]);
  hear('final', '嗯我看看啊');
  await sleep(700);
  assert.deepEqual(log.sent, ['现在几点了'], 'its echo is not a message');
});

test('the reply follows its opener after a pause, on time even when it was late or starts with silence', async (t) => {
  const pause = async (options) => {
    const { it, log, hear } = voice(t, { fillers: FILLER, ...options });
    hear('final', '现在几点了');
    await sleep(650);
    await it.say('现在下午一点半', 3_000);
    await it.tail;
    assert.equal(log.pcm.lastIndexOf(1), 9);
    return log.at[10] - log.at[9] - 40; // from the end of the opener's last frame
  };
  const [plain, silent, slow] = await Promise.all([pause({}), pause({ lead: 120 }), pause({ slow: 1_000 })]);
  for (const [name, ms] of Object.entries({ plain, silent })) assert.ok(ms > 110 && ms < 250, `${name}: ${ms}`);
  assert.ok(slow > 500 && slow < 750, `said as soon as it is there: ${slow}`);
});

test('a reply of nothing but silence after its opener is an error, not an endless wait', async (t) => {
  const { it, hear } = voice(t, { fillers: FILLER, seconds: 0, lead: 160 });
  hear('final', '现在几点了');
  await sleep(650);
  await assert.rejects(it.say('现在下午一点半', 3_000), { code: 'not_sent', message: /no audio/ });
});

test('the pause depends on the opener, and is not always the same', () => {
  const middle = (text, tone) => Math.round(pauseAfter({ text, tone }, () => 0.5));
  assert.ok(middle('嗯，简单说，', '平和') < middle('嗯，是这样。', '平和'));
  assert.ok(middle('嗯，是这样。', '平和') < middle('嗯，怎么说呢。', '思考'));
  assert.ok(middle('Sure, no problem.', '轻快') < middle('好，没问题。', '轻快'));
  assert.notEqual(pauseAfter({ text: '好。' }, () => 0), pauseAfter({ text: '好。' }, () => 1));
});

test('what sounds complete is handed over sooner than what does not', async (t) => {
  const { log, hear } = voice(t);
  hear('final', '现在几点了？');
  await sleep(400);
  assert.deepEqual(log.sent, ['现在几点了？']);
  hear('final', '我想问的是');
  await sleep(400);
  assert.equal(log.sent.length, 1);
  await sleep(300);
  assert.equal(log.sent.length, 2);
});

test('alone with the owner, every sentence goes out at once', async (t) => {
  let alone = true;
  const { log, hear } = voice(t, { direct: () => alone });
  hear('partial', '帮我给');
  hear('final', '帮我给小王');
  assert.deepEqual(log.sent, ['帮我给小王']);
  hear('final', '发个消息');
  assert.deepEqual(log.sent, ['帮我给小王', '发个消息']);
  alone = false;
  hear('final', '有人进来了');
  assert.equal(log.sent.length, 2, 'with others there it still waits for the rest');
  await sleep(700);
  assert.equal(log.sent.length, 3);
});

test('a reply to half of what the owner said is not spoken, whenever the rest comes', async (t) => {
  const { it, log, hear } = voice(t, { direct: () => true, slow: 600 });
  hear('final', '帮我看一下明天');
  const waiting = it.say('明天是周一', 3_000); // the gap is not there yet
  hear('partial', '下午的会');
  hear('final', '下午的会几点');
  await assert.rejects(waiting, { code: 'not_sent', message: /went on talking/ });
  const synthesizing = it.say('下午三点', 3_000);
  await sleep(200);
  hear('final', '还有后天的呢');
  await assert.rejects(synthesizing, { code: 'not_sent', message: /went on talking/ });
  assert.equal(log.frames, 0);
  const noise = it.say('后天没有会', 3_000);
  hear('final', '嗯');
  await noise;
  assert.ok(log.frames, 'a listening noise changes nothing');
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
  hear('final', '别说了，先说别的');
  await said;
  await sleep(700);
  assert.match(log.sent.at(-1), /^别说了，先说别的\n（.*当作完全没说：“现在下午一点半”）$/);
  assert.equal(log.clears, 1);
  const broken = voice(t, { fillers: FILLER, fails: true });
  broken.hear('final', '现在几点了');
  await assert.rejects(broken.it.say('现在下午一点半', 3_000), { code: 'not_sent', message: /no voice/ });
});

// A voice at 120 Hz, unless the text or the tone says otherwise.
const hum = (hz, seconds = 0.6) => Buffer.from(Int16Array.from({ length: seconds * 24_000 }, (_, i) => 8_000 * Math.sin((2 * Math.PI * hz * i) / 24_000)).buffer);
function library(t, { hz = () => 120, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fillers-')), ...options } = {}) {
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const made = [];
  const fillers = new Fillers({ speech: {}, logger, dir, seeds: [['嗯', '平和'], ['啊', '平和'], ['好，没问题。', '轻快']],
    async* synthesizer(text, { speaker, tone }) {
      if (tone) made.push(speaker + text);
      yield hum(tone ? hz(text) : 120);
    }, ...options });
  return { fillers, made, dir };
}

test('openers are made once per voice, kept on disk, and made again when the way to make them changes', async (t) => {
  const { fillers, made, dir } = library(t);
  await fillers.load('a');
  await fillers.load('a');
  assert.deepEqual(made, ['a嗯', 'a啊', 'a好，没问题。']);
  const again = library(t, { dir });
  assert.equal(again.fillers.pick('a', '好没问题', '轻快').text, '好，没问题。');
  assert.deepEqual(again.made, [], 'not made again after a restart');
  const file = path.join(dir, 'a', 'index.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), making: undefined }));
  const later = library(t, { dir, hz: (text) => (text === '啊' ? 240 : 120) });
  assert.equal(later.fillers.pick('a', '好没问题', '轻快'), null, 'not the old recording');
  await sleep(200);
  assert.ok(later.fillers.pick('a', '好没问题', '轻快'));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).clips.length, 2, 'the one that came out wrong is gone');
});

test('a voice has its openers from its first reply on, and those missing are made', async (t) => {
  const { fillers, made, dir } = library(t);
  const { it } = voice(t, { fillers });
  await it.say('换个声音说话', 2_000, 'b');
  await sleep(150);
  assert.deepEqual(made, ['b嗯', 'b啊', 'b好，没问题。'], 'though that reply had none');
  const file = path.join(dir, 'b', 'index.json');
  const index = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...index, clips: index.clips.slice(1) }));
  const again = library(t, { dir });
  await again.fillers.load('b');
  assert.deepEqual(again.made, ['b嗯']);
});

test('only the very opener asked for is said; a new one is there the next time', async (t) => {
  const { fillers, made } = library(t);
  await fillers.load('a');
  assert.equal(fillers.pick('a'), null, 'none asked for');
  assert.equal(fillers.pick('a', '好的，没问题。', '轻快'), null, 'a close one does not stand in');
  assert.equal(fillers.pick('a', '好，没问题。', '抱歉'), null, 'nor one in another tone');
  await sleep(150);
  assert.deepEqual(made.slice(3), ['a好的，没问题。', 'a好，没问题。']);
  assert.equal(fillers.pick('a', '好的没问题', '轻快').text, '好的，没问题。');
  fillers.pick('a', '这一句实在是太长了不能算是开头的话', '平和');
  fillers.pick('a', '哈', '没有这种语气');
  await sleep(50);
  assert.equal(made.length, 5, 'neither is an opener');
  fillers.pick('a', 'Well, let me think.', '思考');
  await sleep(120);
  assert.equal(fillers.pick('a', 'Well, let me think.', '思考').text, 'Well, let me think.', 'English takes more letters');
});

test('a voice that can follow on says an opener right after a sentence, in a session of its own', async (t) => {
  const calls = [];
  const { fillers } = library(t, { seeds: [['嗯', '平和']], async* synthesizer(text, { session }) { calls.push([text, session]); yield hum(120); } });
  await fillers.load('x_v3_y');
  const [, [before, session], opener] = calls;
  assert.ok(session && before.length > 12);
  assert.deepEqual(opener, ['嗯', session]);
  calls.length = 0;
  await fillers.load('x_v2_y');
  assert.deepEqual(calls.map(([, id]) => id), [undefined, undefined]);
});

test('of several takes, the one closest to the pitch of the voice is kept', async (t) => {
  assert.ok(Math.abs(pitch(hum(120)) - 120) < 3 && Math.abs(pitch(hum(220)) - 220) < 6);
  assert.equal(pitch(Buffer.alloc(48_000)), 0);
  const takes = [240, 125, 200];
  const { fillers, made } = library(t, { seeds: [['嗯', '平和']], hz: () => takes.shift() });
  await fillers.load('a');
  assert.equal(made.length, 2, 'the second is close enough');
  assert.ok(Math.abs(pitch(fillers.pick('a', '嗯').pcm) - 125) < 4);
  const off = library(t, { seeds: [['嗯', '平和']], hz: () => 240 });
  await off.fillers.load('a');
  assert.equal(off.made.length, 3);
  assert.equal(off.fillers.pick('a', '嗯'), null, 'none is close: rather no opener');
});

test('a tone directs a 3.0 voice, in words or with a tag for a sound', async () => {
  const bodies = [];
  const fetchImpl = async (_, { body }) => { bodies.push(JSON.parse(body)); return new Response(''); };
  const run = async (speaker, tone) => { for await (const _ of synthesize('好', { apiKey: 'k', speaker, tone, fetchImpl })); };
  await run('a_v3_b', { instruction: '轻快', tag: 'chuckles' });
  await run('a_v3_b', { instruction: '轻快' });
  await run('a_v3_b');
  for await (const _ of synthesize('好', { apiKey: 'k', speaker: 'a_v3_b', session: 's', fetchImpl }));
  assert.equal(bodies.pop().session_id, 's');
  assert.deepEqual(bodies.map((b) => [b.text, b.voice_settings?.instructions, b.enable_inline_tag]),
    [['[chuckles]好', ['轻快'], true], ['好', ['轻快'], false], ['好', undefined, false]]);
});

test('a filler is as loud as a reply, without the silence around it', () => {
  const tone = (level) => Buffer.from(Int16Array.from({ length: 2_400 }, (_, index) => (index % 2 ? level : -level)).buffer);
  const silence = Buffer.alloc(48_000);
  for (const level of [1_200, 4_800]) {
    const pcm = shape(Buffer.concat([silence, tone(level), silence]));
    assert.equal(pcm.length, 960 + 4_800);
    assert.equal(Math.abs(pcm.readInt16LE(2_000)), 2_400);
  }
  assert.equal(shape(Buffer.alloc(100)).length, 0);
});

test('a clip kept from before loses the pause at its end', async (t) => {
  const { fillers, dir } = library(t);
  await fillers.load('a');
  const { id, pcm } = fillers.pick('a', '好没问题', '轻快');
  fs.writeFileSync(path.join(dir, 'a', `${id}.pcm`), Buffer.concat([pcm, Buffer.alloc(19_200)]));
  assert.equal(library(t, { dir }).fillers.pick('a', '好没问题', '轻快').pcm.length, pcm.length);
});

test('silence is made up as it passes, whatever the recognizer answers meanwhile', async (t) => {
  let socket;
  class Socket extends EventTarget {
    constructor() { super(); socket = this; this.readyState = 1; this.bytes = 0; }
    send() { this.bytes += 3_200; }
    close() {}
    answer() { this.dispatchEvent(Object.assign(new Event('message'), { data: Buffer.from([0x11, 0x90, 0x10, 0, 0, 0, 0, 0]) })); }
  }
  const it = new Recognizer({ apiKey: 'k', logger, onText() {}, WebSocketImpl: Socket });
  t.after(() => it.close());
  socket.answer();
  it.feed(Buffer.alloc(3_200));
  const before = socket.bytes;
  const answers = setInterval(() => socket.answer(), 60);
  await sleep(800);
  clearInterval(answers);
  const made = (socket.bytes - before) / 32;
  assert.ok(made >= 500 && made <= 850, `${made} ms of silence in 800`);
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

const OWNER = { id: 'ou_owner', user_type: 1, status: 2 };
const GUEST = { id: 'ou_guest', user_type: 1, status: 2, is_external: true };
const BOT = { id: 'ou_bot', user_type: 10, status: 2 };

async function meeting(t) {
  const world = { meetings: [{ meeting_id: 'm1' }], people: [OWNER, BOT], events: [], said: [], counts: 0 };
  const lark = {
    profile: 'p',
    preflight: async () => ({ version: '1', owner: { id: 'ou_owner', target: { user_id: 'ou_owner' } } }),
    async runJson(args) {
      if (args.includes('+meeting-list-active')) return { data: { meetings: world.meetings } };
      if (args.includes('get')) { world.counts += 1; await world.slow; return { data: { meeting: { participants: world.people } } }; }
      return { data: { url: 'wss://meeting' } };
    },
  };
  const client = new LarkMeetingClient({ agentName: 'Fern', dataDir: os.tmpdir(), meetingVoice: { apiKey: 'k', speaker: 'v', aliases: ['Burn'] } }, null, logger, {
    lark,
    createVoice: (options) => { Object.assign(world, options); return { hear() {}, setSpeakable() {}, close() {}, say: async (text) => world.said.push(text) }; },
    createAudio: () => { const end = Promise.withResolvers(); return { connect: async () => {}, closed: end.promise, close: () => end.resolve({ reason: 'closed' }) }; },
    createFillers: ({ speech }) => ({ load: async (speaker) => { world.prepared = [speech.apiKey, speaker]; } }),
  });
  world.client = client;
  world.hear = async (text) => { world.onVoice(); await sleep(10); world.onText(text); return world.events.at(-1); };
  world.send = (chat, text = '发了') => client.sendMessage({ chat_id: chat, content: { type: 'markdown', text } });
  await client.preflight();
  client.startSubscription((line) => world.events.push(JSON.parse(line)));
  await sleep(20);
  t.after(() => client.stop());
  return world;
}
