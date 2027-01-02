// SPDX-License-Identifier: AGPL-3.0
import { createLogger, serve } from './src/bridge.mjs';

// The sign-in and the chats are for this user alone.
process.umask(0o077);
// Libraries must not write to stdout, which is the protocol, nor keys to the log.
for (const name of ['log', 'info', 'debug', 'warn', 'error', 'trace']) console[name] = () => {};

const { Client } = await import('./src/client.mjs');

const text = { content: ['markdown', 'file'], mentions: true, idempotent: true, max_text_chars: 30_000 };
const manifest = {
  protocol_version: '0.2', name: 'whatsapp', version: '0.1.0', capabilities: ['events', 'actions'],
  actions: { 'message.send': text, 'message.reply': text, 'message.react': {}, 'message.retract': {} },
  queries: ['chat.list', 'chat.messages', 'chat.members.list', 'message.search', 'message.media'],
  auth_schema: {}, config_schema: {},
  // Uploads, downloads and adding people to a group take a while.
  operation_timeouts_ms: { 'message.send': 120_000, 'message.reply': 120_000, 'message.media': 120_000 },
};

const logger = createLogger();
const { retentionMs } = JSON.parse(process.env.PERSONAL_AGENT_CONNECTOR_CONFIG || '{}');
const client = new Client({ state: process.argv[2], logger, ...(retentionMs ? { retention: retentionMs } : {}) });
await serve({ manifest, client, logger });
process.exit(0);
