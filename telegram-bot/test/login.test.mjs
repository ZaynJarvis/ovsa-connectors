// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { login } from '../login.mjs';
import { Client } from '../src/client.mjs';
import { ANN, BOB, connector, FakeTelegram, GROUP, logger, OWNER, quick, variables, wait } from './fake.mjs';

const begin = async (t, { telegram, state = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-')), ...more }) => {
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const said = [];
  const done = login({ state, env: variables, host: telegram.host, logger, say: line => said.push(line), wait: quick, ...more });
  const link = () => said.find(line => line.scan)?.scan;
  return { state, said, done, link, code: async () => (await wait('the link', link)).split('?start=')[1] };
};

test('whoever opens the bot with the code is the owner, and nothing else is lost', async t => {
  const telegram = await FakeTelegram.start();
  t.after(() => telegram.stop());
  const run = await begin(t, { telegram });
  const code = await run.code();
  assert.match(run.link(), /^https:\/\/t\.me\/nova_bot\?start=[\w-]{24}$/);
  assert.equal(telegram.settings.can_read_all_group_messages, true);
  telegram.push({ message: telegram.dm(BOB, `/start ${code.slice(1)}`) });
  telegram.push({ message: telegram.message(GROUP, BOB, `/start ${code}`) });
  telegram.push({ message: telegram.dm(OWNER, `/start ${code}`) });
  telegram.push({ message: telegram.dm(ANN, 'hello?') });
  assert.equal(await run.done, 0);
  assert.equal(run.said.at(-1), '已配对 Olga Owner');
  assert.deepEqual([telegram.sent().at(-1).params.chat_id, telegram.sent().at(-1).params.text], ['1001', '已配对，之后在这里直接说就行']);
  assert.deepEqual(telegram.last('setMyCommands').scope, { type: 'chat', chat_id: '1001' });

  // The code works once, and the connector goes on from there.
  const client = new Client({ state: run.state, env: variables, host: telegram.host, logger, tuning: { wait: quick, takeOver: 20 } });
  t.after(() => client.stop());
  assert.equal((await client.check()).owner.id, '1001');
  const events = [];
  await client.start(async event => { events.push(event.content.text); }, async () => {});
  telegram.push({ message: telegram.dm(ANN, `/start ${code}`) });
  await wait('the messages', () => events.length === 4);
  assert.deepEqual(events, [`[pressed Start: ${code.slice(1)}]`, `[pressed Start: ${code}]`, 'hello?', `[pressed Start: ${code}]`]);
  assert.equal(client.app.directory.owner.id, '1001');
});

test('a running connector hears the code itself', async t => {
  const first = await connector();
  t.after(() => first.end());
  const run = await begin(t, { telegram: first.telegram, state: first.state });
  const code = await run.code();
  first.telegram.push({ message: first.telegram.dm(ANN, `/start ${code}`) });
  assert.equal(await run.done, 0);
  assert.equal(run.said.at(-1), '已配对 Ann Lee');
  assert.equal(first.client.app.directory.owner.id, '1002');
  assert.equal(first.events.length, 0);
});

test('another bot can sign in while the instance still runs the one before', async t => {
  const first = await connector();
  t.after(() => first.end());
  const telegram = await FakeTelegram.start();
  t.after(() => telegram.stop());
  telegram.token = '888000222:another-one-for-the-tests';
  const run = await begin(t, { telegram, state: first.state, env: { TELEGRAM_BOT_TOKEN: telegram.token } });
  telegram.push({ message: telegram.dm(BOB, `/start ${await run.code()}`) });
  assert.equal(await run.done, 0);
  assert.equal(run.said.at(-1), '已配对 Bob Ray');
  assert.equal(first.client.app.directory.owner.id, '1001');
});

test('what came in during a sign-in is told once the connector takes over', async t => {
  const telegram = await FakeTelegram.start();
  t.after(() => telegram.stop());
  const run = await begin(t, { telegram });
  const code = await run.code();
  const client = new Client({ state: run.state, env: variables, host: telegram.host, logger, tuning: { wait: quick, takeOver: 20 } });
  t.after(() => client.stop());
  await client.check().catch(() => {});
  const events = [];
  await client.start(async event => { events.push(event.content.text); }, async () => {});
  await wait('the connector to have looked', () => telegram.receiving);
  telegram.push({ message: telegram.dm(ANN, 'hello?') });
  telegram.push({ message: telegram.dm(OWNER, `/start ${code}`) });
  assert.equal(await run.done, 0);
  await wait('the message', () => events.length === 1);
  assert.deepEqual(events, ['hello?']);
});

test('says why it did not work', async t => {
  const telegram = await FakeTelegram.start();
  t.after(() => telegram.stop());
  const late = await begin(t, { telegram, until: Date.now() + 200 });
  assert.equal(await late.done, 1);
  assert.equal(late.said.at(-1), '没有等到你打开机器人，登录已取消');
  telegram.failures.push({ method: /^setMySettings$/, code: 404, description: 'Not Found' });
  telegram.settings.can_read_all_group_messages = false;
  telegram.webhook = 'https://elsewhere';
  const taken = await begin(t, { telegram });
  assert.equal(await taken.done, 1);
  assert.match(taken.said.join('\n'), /在 @BotFather 里把 Group Privacy 关掉/);
  assert.match(taken.said.at(-1), /没有配对成功：This bot has a webhook/);
  // It leaves the bot to whoever comes next.
  telegram.webhook = '';
  const next = await begin(t, { telegram, state: taken.state });
  telegram.push({ message: telegram.dm(OWNER, `/start ${await next.code()}`) });
  assert.equal(await next.done, 0);
});
