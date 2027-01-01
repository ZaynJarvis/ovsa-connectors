// SPDX-License-Identifier: AGPL-3.0
import { createInterface } from 'node:readline';
import { fromEnv } from './src/feishu.mjs';
import { LarkMeetingClient } from './src/meeting.mjs';

const operations = ['message.send', 'message.reply'];
const manifest = {
  protocol_version: '0.2', name: 'larkmeet', version: '0.3.0', capabilities: ['events', 'actions'],
  // `voice`: a message may name its voice and opener. Interim messages would only talk over people.
  actions: { 'message.send': { content: ['markdown'], interim: false, voice: true }, 'message.reply': { content: ['markdown'], interim: false } },
  queries: [], auth_schema: {}, config_schema: {},
  operation_timeouts_ms: Object.fromEntries(operations.map(name => [name, 45000])),
};

// One JSON line each; an error is only named, so no address or key gets out.
const log = level => (message, { error, ...fields } = {}) =>
  console.error(JSON.stringify({ level, message, ...fields, ...(error ? { error: error.name ?? String(error) } : {}) }));
const logger = { debug() {}, info: log('info'), warn: log('warn'), error: log('error') };
const output = item => process.stdout.write(JSON.stringify(item) + '\n');
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
let client;
async function run({ type, protocol_version, operation, payload }) {
  if (protocol_version !== '0.2' || type !== 'REQUEST') throw new Error();
  switch (operation) {
    case 'spec': return { manifest };
    case 'check': {
      if (Number(process.versions.node.split('.')[0]) < 24) throw new Error();
      const next = new LarkMeetingClient({ ...fromEnv(), state: process.argv[2] }, logger);
      const checked = await next.preflight();
      await client?.stop();
      client = next;
      return checked;
    }
    case 'start': client.startSubscription(line => process.stdout.write(line + '\n')); return {};
    case 'pause': await client?.stopSubscription(); return {};
    case 'stop': await client?.stop(); return {};
    case 'action':
      if (payload?.name === 'message.send') return client.sendMessage(payload.input);
      if (payload?.name === 'message.reply') return client.replyMessage(payload.input);
  }
  throw new Error();
}
async function respond(item) {
  const result = { protocol_version: '0.2', type: 'RESULT', request_id: item.id };
  try { output({ ...result, ok: true, result: await run(item) }); }
  catch (e) {
    const error = item.operation === 'check' ? 'Check Node 24, channel ENV and Feishu meeting permission'
      : e.code === 'not_sent' ? e.message : 'Meeting request declined or unconfirmed';
    output({ ...result, ok: false, error, ...(e.code === 'not_sent' ? { code: e.code } : {}) });
  }
}
for await (const line of lines) {
  let item;
  try { item = JSON.parse(line); } catch { continue; }
  if (item?.operation === 'action') { void respond(item); continue; }
  if (!item?.id) continue;
  await respond(item);
  if (item.operation === 'stop') break;
}
await client?.stop();
process.stdout.write('', () => process.exit(0));
