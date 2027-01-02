// SPDX-License-Identifier: AGPL-3.0
// How Teams reaches the bot, how the bot signs in, and how the owner pairs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, createPublicKey, verify, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { login } from '../login.mjs';
import { Account, BOT as SCOPE } from '../src/account.mjs';
import { Client } from '../src/client.mjs';
import { Files } from '../src/files.mjs';
import { digest } from '../src/ids.mjs';
import { Store } from '../src/store.mjs';
import { ANN, APP, connector, FakeTeams, logger, OWNER, TENANT, variables, wait } from './fake.mjs';

const quick = { ready: 500, ping: 20, silence: 2000, early: 0, overlap: 30, refused: 20, wait: () => 5 };
const folder = t => {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-'));
  t.after(() => fs.rmSync(made, { recursive: true, force: true }));
  return made;
};
// Runs the sign-in and collects what it shows.
async function signIn(options) {
  const lines = [];
  const code = await login({ env: variables, logger, say: line => { lines.push(line); }, patience: 1000, until: Date.now() + 5000, times: quick, ...options });
  return { code, lines };
}

test('a socket is open in every region, and answers Teams', async t => {
  const teams = await connector({ tuning: { times: quick } });
  t.after(() => teams.end());
  assert.deepEqual(teams.teams.live().map(one => one.region).sort(), ['amer', 'apac', 'emea']);
  await wait('pings', () => teams.teams.live().every(one => one.pings > 1));
  const answer = await teams.teams.deliver(teams.teams.dm(ANN, 'hi'), { region: 'apac' });
  assert.deepEqual([answer.protocolVersion, answer.status, answer.botKey, answer.envelopeId.slice(0, 2)], [1, 200, APP, 'e-']);
  await wait('the event', () => teams.events.length === 1);
  assert.equal((await teams.teams.deliver({ ...teams.teams.dm(ANN, ''), type: 'invoke', name: 'task/fetch' })).status, 501);
});

test('a socket is replaced before it runs out, and opened again when it breaks', async t => {
  const fake = await FakeTeams.start();
  fake.expiresIn = 0.3;
  const teams = await connector({ teams: fake, tuning: { times: { ...quick, early: 100 } } });
  t.after(() => teams.end());
  const [first] = fake.live('emea');
  await wait('a replacement', () => fake.connects.some(one => one.replaces === first.id));
  await wait('the old one to go', () => !first.open);
  assert.equal(fake.live('emea').length >= 1, true);
  fake.expiresIn = 3600;
  await wait('a long one', () => fake.live('emea').length === 1 && fake.connects.filter(one => one.region === 'emea').length >= 3);
  const before = fake.live('emea')[0];
  before.peer.socket.destroy();
  await wait('a new socket', () => fake.live('emea').some(one => one !== before));
  await teams.tell(fake.dm(ANN, 'still here'));
});

test('a region that turns the app away does not stop the others; all of them do', async t => {
  const fake = await FakeTeams.start();
  fake.refused = { apac: { status: 403 } };
  const teams = await connector({ teams: fake, tuning: { times: quick } });
  t.after(() => teams.end());
  await wait('two sockets', () => fake.live().length === 2);
  await teams.tell(fake.dm(ANN, 'hi'));
  assert.equal(teams.failed, null);
  fake.refused = { apac: { status: 403 }, emea: { status: 403 }, amer: { status: 403 } };
  for (const { peer } of fake.live()) peer.socket.destroy();
  await wait('the failure', () => teams.failed);
  assert.match(teams.failed, /^Socket Mode is off for this bot\. Turn it on with: teams app update/);
});

test('a secret that is no longer good is reported while the connector runs', async t => {
  const fake = await FakeTeams.start();
  const teams = await connector({ teams: fake, tuning: { times: quick } });
  t.after(() => teams.end());
  fake.secret = 'a newer secret';
  // Microsoft being busy is no reason to give up.
  fake.busy = true;
  const again = () => { teams.client.app.account.forget(SCOPE); for (const { peer } of fake.live()) peer.socket.destroy(); };
  again();
  await wait('a few tries', () => fake.tokens.length > 8);
  assert.equal(teams.failed, null);
  fake.busy = false;
  await wait('the failure', () => teams.failed);
  assert.equal(teams.failed, 'MSTEAMS_CLIENT_SECRET is not a secret of this app. It takes the value of the secret, not its id');
});

test('a request to the address is taken only from Microsoft', async t => {
  const port = await new Promise(resolve => { const server = net.createServer().listen(0, '127.0.0.1', () => { const { port: free } = server.address(); server.close(() => resolve(free)); }); });
  const teams = await connector({ env: { MSTEAMS_PORT: String(port) } });
  t.after(() => teams.end());
  const { teams: fake } = teams;
  const post = async (activity, token, where = '/api/messages') => (await fetch(`http://127.0.0.1:${port}${where}`, { method: 'POST', body: JSON.stringify(activity), headers: token ? { authorization: `Bearer ${token}` } : {} })).status;
  await wait('the port', () => post({}).catch(() => null));
  const message = fake.dm(ANN, 'hi');
  const past = Math.floor(Date.now() / 1000) - 3600;
  assert.equal(await post(message, fake.signed(message)), 200);
  await wait('the event', () => teams.events.length === 1);
  const other = fake.dm(ANN, 'forged');
  const [head, , signature] = fake.signed(other).split('.');
  const body = Buffer.from(JSON.stringify({ iss: 'https://api.botframework.com', aud: APP, exp: past + 9999, serviceurl: other.serviceUrl })).toString('base64url');
  for (const token of [null, 'x.y.z', `${head}.${body}.${signature}`, fake.signed(other, { aud: TENANT }), fake.signed(other, { exp: past }), fake.signed(other, { iss: 'https://sts.windows.net/x/' }), fake.signed(other, { serviceurl: 'https://elsewhere.example/' }), fake.signed(other, { kid: 'key-2' })]) {
    assert.equal(await post(other, token), 401);
  }
  assert.equal(await post(other, fake.signed(other), '/'), 404);
  assert.equal(teams.events.length, 1);
  assert.equal(fake.connects.length, 0);
});

test('whoever sends the code from the sign-in is the owner', async t => {
  const fake = await FakeTeams.start();
  t.after(() => fake.stop());
  const state = folder(t);
  const running = signIn({ state, hosts: fake.hosts });
  await wait('the sockets', () => fake.live().length === 3);
  const file = path.join(state, fs.readdirSync(state).find(name => /^bot-.*\.db$/.test(name)));
  const look = new Store(file);
  const { code } = await wait('the code', () => look.setting('claim'));
  look.close();
  assert.match(code, /^\d{8}$/);
  await fake.deliver(fake.group(ANN, code));
  await fake.deliver(fake.dm(ANN, '12345678'));
  await fake.deliver(fake.dm(OWNER, `${code} `));
  const { code: exit, lines } = await running;
  assert.equal(exit, 0);
  assert.deepEqual(lines[1], { scan: `https://teams.microsoft.com/l/chat/0/0?users=28:${APP}&message=${code}`, where: 'Teams' });
  assert.equal(lines.at(-1), '已配对 Olga Owner');
  assert.equal(fake.sent().at(-1).body.text, '已配对，之后在这里直接说就行');
  await wait('the sockets to close', () => !fake.live().length);

  // What came in the meantime is still there for the agent.
  const teams = await connector({ teams: fake, state, pair: false });
  assert.equal(teams.checked.owner.id, OWNER.aadObjectId);
  await wait('the messages', () => teams.events.length === 2);
  assert.deepEqual(teams.events.map(event => event.content.text), [code, '12345678']);

  // With the connector running, the code arrives there.
  const again = signIn({ state, hosts: fake.hosts });
  const claim = await wait('the new code', () => teams.client.app.store.setting('claim'));
  await fake.deliver(fake.dm(ANN, claim.code));
  assert.equal((await again).lines.at(-1), '已配对 Ann Lee');
  assert.equal((await teams.client.check()).owner.id, ANN.aadObjectId);
  await teams.client.stop();
});

test('another bot can sign in while the instance still runs the one before', async t => {
  const first = await connector();
  const fake = await FakeTeams.start();
  t.after(async () => { await first.end(); await fake.stop(); });
  const other = '22222222-2222-4333-8444-555555555555';
  const running = signIn({ state: first.state, hosts: fake.hosts, env: { ...variables, MSTEAMS_CLIENT_ID: other } });
  await wait('the sockets', () => fake.live().length === 3);
  const look = new Store(path.join(first.state, `bot-${digest(other).slice(0, 16)}.db`));
  const { code } = await wait('the code', () => look.setting('claim'));
  look.close();
  await fake.deliver({ ...fake.dm(ANN, code), recipient: { id: `28:${other}`, name: 'Other' } });
  assert.equal((await running).lines.at(-1), '已配对 Ann Lee');
  assert.equal((await first.client.check()).owner.id, OWNER.aadObjectId);
});

test('what came in during a sign-in is told once the connector takes over', async t => {
  const fake = await FakeTeams.start();
  const state = folder(t);
  const running = signIn({ state, hosts: fake.hosts });
  await wait('the sockets', () => fake.live().length === 3);
  const client = new Client({ state, env: variables, hosts: fake.hosts, logger, tuning: { takeOver: 20, times: quick } });
  t.after(async () => { await client.stop(); await fake.stop(); });
  await client.check().catch(() => {});
  const events = [];
  await client.start(async event => { events.push(event.content.text); }, async () => {});
  await fake.deliver(fake.dm(ANN, 'hello?'));
  await fake.deliver(fake.dm(OWNER, client.app.store.setting('claim').code));
  assert.equal((await running).code, 0);
  await wait('the message', () => events.length === 1);
  assert.deepEqual(events, ['hello?']);
});

test('a sign-in that cannot work says why', async t => {
  const fake = await FakeTeams.start();
  t.after(() => fake.stop());
  const last = async options => { const { code, lines } = await signIn({ state: folder(t), hosts: fake.hosts, ...options }); assert.equal(code, 1); return lines.at(-1); };
  assert.match(await last({ env: { ...variables, MSTEAMS_CLIENT_SECRET: 'wrong' } }), /MSTEAMS_CLIENT_SECRET is not a secret of this app/);
  assert.match(await last({ env: { ...variables, MSTEAMS_TENANT_ID: 'contoso' } }), /MSTEAMS_TENANT_ID needs an id/);
  assert.match(await last({ until: Date.now() + 300 }), /没有收到配对码/);
  fake.refused = { apac: { status: 403 }, emea: { status: 403 }, amer: { status: 403 } };
  assert.match(await last({}), /Socket Mode is off for this bot/);
});

test('a second process waits for the sockets', async t => {
  const teams = await connector();
  const other = await connector({ teams: teams.teams, state: teams.state, pair: false });
  t.after(() => other.end());
  await new Promise(resolve => { setTimeout(resolve, 60); });
  assert.equal(teams.teams.connects.length, 3);
  await teams.client.stop();
  await wait('the other sockets', () => teams.teams.sockets.slice(3).filter(one => one.open).length === 3);
  await other.tell(teams.teams.dm(ANN, 'hi'));
});

test('tokens are kept until they run out, and a certificate proves the app to SharePoint', async t => {
  const fake = await FakeTeams.start();
  t.after(() => fake.stop());
  const state = folder(t);
  const pem = path.join(state, 'app.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test', '-keyout', `${pem}.key`, '-out', `${pem}.crt`], { stdio: 'ignore' });
  fs.writeFileSync(pem, fs.readFileSync(`${pem}.key`, 'utf8') + fs.readFileSync(`${pem}.crt`, 'utf8'));
  const account = new Account({ env: { ...variables, MSTEAMS_CERTIFICATE: pem }, hosts: fake.hosts });
  const [a, b] = await Promise.all([account.token(SCOPE), account.token(SCOPE)]);
  assert.equal(a, b);
  assert.equal(fake.tokens.length, 1);

  const files = new Files({ store: { finish() {}, done() {} }, account, media: state, logger });
  fake.files.set('/drive/a?sig=%2f', { body: Buffer.from('x'), token: 'drive-' });
  const got = await files.get({ id: 'c' }, 'm', { id: '1', type: 'file', name: 'a.txt', url: `${fake.at}/drive/a?sig=%2f`, tenant: TENANT, from: 'drive' });
  assert.equal(fs.readFileSync(got.path, 'utf8'), 'x');
  const asked = fake.tokens.at(-1);
  assert.deepEqual([asked.scope, asked.client_secret], [`https://${new URL(fake.at).host}/.default`, undefined]);
  const [head, claims, signature] = asked.client_assertion.split('.');
  const key = createPublicKey(new X509Certificate(fs.readFileSync(pem)).publicKey.export({ type: 'spki', format: 'pem' }));
  assert.equal(verify('sha256', Buffer.from(`${head}.${claims}`), { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, Buffer.from(signature, 'base64url')), true);
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).iss, APP);
  const plain = new Files({ store: { finish() {}, done() {} }, account: new Account({ env: variables, hosts: fake.hosts }), media: state, logger });
  await assert.rejects(plain.get({ id: 'c' }, 'n', { id: '1', type: 'file', name: 'a.txt', url: `${fake.at}/drive/a?sig=%2f`, from: 'drive' }), /only to apps with a certificate/);
});
