// SPDX-License-Identifier: AGPL-3.0
// The program itself, as Core runs it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';

const root = path.join(import.meta.dirname, '..');

test('answers the protocol, and says what to do before it is signed in', async t => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-'));
  const child = spawn(process.execPath, ['connector.mjs', state], { cwd: root, env: { PATH: process.env.PATH, WHATSAPP_OWNER_PHONE: '+4915112345678' }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { child.kill(); fs.rmSync(state, { recursive: true, force: true }); });
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (operation, payload = {}) => {
    child.stdin.write(`not json\n${JSON.stringify({ protocol_version: '0.2', type: 'REQUEST', id: operation, operation, payload })}\n`);
    const answer = JSON.parse((await answers.next()).value);
    assert.deepEqual([answer.protocol_version, answer.type, answer.request_id], ['0.2', 'RESULT', operation]);
    return answer;
  };
  const { result: { manifest } } = await ask('spec');
  const declared = JSON.parse(fs.readFileSync(path.join(root, 'ovsa.connector.json'), 'utf8'));
  assert.equal(manifest.name, declared.id);
  assert.match((await ask('check')).error, /^Not signed in to WhatsApp\. Run: ovsa login whatsapp/);
  // JSON leaves U+2028 as it is, and some readers of lines cut there.
  assert.match((await ask('action', { name: 'message.send', input: { text: 'one\u2028two' } })).error, /no such operation/);
  await ask('stop');
  assert.equal(await new Promise(resolve => { child.once('exit', resolve); }), 0);
});
