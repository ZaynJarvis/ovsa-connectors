// SPDX-License-Identifier: AGPL-3.0
import { createLogger, serve } from './src/bridge.mjs';
import { Client } from './src/client.mjs';
import { useProxy } from './src/proxy.mjs';

// The chats and their files are for this user alone.
process.umask(0o077);
useProxy();

const text = { content: ['markdown', 'file'], mentions: true, max_text_chars: 28_000 };
const manifest = {
  protocol_version: '0.2', name: 'msteams', version: '0.1.0', capabilities: ['events', 'actions'],
  actions: { 'message.send': text, 'message.reply': { ...text, thread: true }, 'message.react': {}, 'message.retract': {} },
  queries: ['chat.list', 'chat.messages', 'chat.members.list', 'thread.messages', 'message.search', 'message.media'],
  auth_schema: {}, config_schema: {},
  // Teams may ask to wait before it takes a message.
  operation_timeouts_ms: { 'message.send': 120_000, 'message.reply': 120_000, 'message.media': 120_000, 'chat.list': 60_000 },
};

const logger = createLogger();
const { retentionMs } = JSON.parse(process.env.PERSONAL_AGENT_CONNECTOR_CONFIG || '{}');
const client = new Client({ state: process.argv[2], logger, ...(retentionMs ? { retention: retentionMs } : {}) });
await serve({ manifest, client, logger });
process.exit(0);
