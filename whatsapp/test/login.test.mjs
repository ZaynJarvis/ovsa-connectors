// SPDX-License-Identifier: AGPL-3.0
// The sign-in, with a phone that scans or does not.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { login } from '../login.mjs';
import { Sessions } from '../src/account.mjs';
import { Store } from '../src/store.mjs';
import { ALICE, FakeSocket, logger, ME, pn } from './fake.mjs';

const closed = statusCode => Object.assign(new Error('closed'), { output: { statusCode } });
const HINT = '手机打开 WhatsApp：设置 > 已关联设备 > 关联设备，扫下面的码';

// connections: what happens on each, given the events of its socket.
async function run(t, ...connections) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const lines = [];
  const open = async () => {
    const socket = new FakeSocket();
    const happens = connections.shift();
    socket.connect = async () => happens(socket.ev);
    return { socket, identity: () => ME, close: () => socket.destroy() };
  };
  const code = await login({ state, logger, open, settle: 20, again: 1, say: line => lines.push(line) });
  assert.equal(connections.length, 0);
  return { code, lines, sessions: new Sessions(state) };
}
const shows = qr => ev => { ev.emit('connection.update', { qr }); throw closed(408); };
const scans = qr => ev => {
  ev.emit('connection.update', { qr });
  ev.emit('connection.update', { isNewLogin: true });
  ev.emit('messaging-history.set', { messages: [{ key: { remoteJid: pn(ALICE), id: 'H1' }, messageTimestamp: 1e9, message: { conversation: 'from before' } }] });
  ev.emit('connection.update', { receivedPendingNotifications: true });
};
const fails = code => () => { throw closed(code); };

test('shows new codes until one is scanned, and keeps the chats that come then', async t => {
  const { code, lines, sessions } = await run(t, shows('first'), fails(408), scans('second'));
  assert.equal(code, 0);
  assert.deepEqual(lines, [HINT, { scan: 'first', where: 'WhatsApp' }, { scan: 'second', where: 'WhatsApp' }, '已扫码，正在登录', `已登录 Nova ${ME.phone}`]);
  const { session, ...account } = sessions.current();
  assert.deepEqual(account, ME);
  assert.match(session, /^session-/);
  const store = new Store(sessions.chats(ME.id));
  assert.equal(store.staged().value.messages[0].content.text, 'from before');
  store.close();
});

test('says so when WhatsApp cannot be reached, or does not want this account', async t => {
  const unreachable = await run(t, fails(408), fails(408), fails(408));
  assert.equal(unreachable.code, 1);
  assert.deepEqual(unreachable.lines, [HINT, '连不上 WhatsApp。请检查网络，需要代理时设置 HTTPS_PROXY']);
  assert.equal(unreachable.sessions.current(), null);
  assert.match((await run(t, fails(403))).lines.at(-1), /locked this account/);
});
