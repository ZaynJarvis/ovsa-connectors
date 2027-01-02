// SPDX-License-Identifier: AGPL-3.0
// The linked device of one instance: its sign-in on disk and its connection.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import makeWASocket, {
  defaultReconnectPolicy, fetchLatestWaWebVersion, isJidBroadcast, isJidNewsletter, makeCacheableSignalKeyStore, useSqliteAuthState,
} from 'baileys';
import { Refusal } from './bridge.mjs';
import { digest, phoneOf, plain } from './ids.mjs';

const SIGN_IN = 'Sign in again: ovsa login whatsapp <instance>';
export const OUTDATED = 405;
// Closed for good: connecting again does not help.
const ENDED = {
  401: `WhatsApp signed this device out. ${SIGN_IN}`,
  402: 'WhatsApp banned this account for a while. The app on the phone shows how long',
  403: 'WhatsApp locked this account. The app on the phone shows why',
  [OUTDATED]: 'WhatsApp no longer accepts this version of the connector. Update it with ovsa connector add',
  406: 'WhatsApp banned this account',
  411: `WhatsApp refused this device. ${SIGN_IN}`,
  440: 'Another program took this WhatsApp sign-in over',
};
export const statusOf = error => error?.output?.statusCode ?? null;
export const ended = error => ENDED[statusOf(error)] ?? null;
export const signedOut = error => [401, 411].includes(statusOf(error));

const SQLITE = ['', '-wal', '-shm', '-journal'];
const remove = file => { for (const suffix of SQLITE) fs.rmSync(file + suffix, { force: true }); };

// login.json names the session in use. A new sign-in writes a session of its
// own and is named only once it works, so it never disturbs a running one.
export class Sessions {
  constructor(directory) {
    if (!directory) throw new Refusal('The state directory is missing');
    this.directory = path.resolve(directory);
    fs.mkdirSync(this.media, { recursive: true, mode: 0o700 });
  }

  get media() { return path.join(this.directory, 'media'); }
  session(name) { return path.join(this.directory, `${name}.db`); }
  chats(accountId) { return path.join(this.directory, `chats-${digest(accountId).slice(0, 16)}.db`); }

  current() {
    try {
      const login = JSON.parse(fs.readFileSync(path.join(this.directory, 'login.json'), 'utf8'));
      return /^session-[0-9a-f]{16}$/.test(login.session) && login.id ? login : null;
    } catch { return null; }
  }
  create() { return `session-${randomBytes(8).toString('hex')}`; }
  adopt(login) {
    const file = path.join(this.directory, 'login.json');
    fs.writeFileSync(`${file}.new`, JSON.stringify(login), { mode: 0o600 });
    fs.renameSync(`${file}.new`, file);
    return login;
  }
  forget(login) {
    if (this.current()?.session === login.session) fs.rmSync(path.join(this.directory, 'login.json'), { force: true });
    remove(this.session(login.session));
  }

  // Leftovers of other sign-ins and accounts, unless one is being made now.
  clean(login) {
    const keep = new Set([login.session, path.basename(this.chats(login.id), '.db')]);
    for (const name of fs.readdirSync(this.directory)) {
      const base = /^((?:session|chats)-[0-9a-f]{16})\.(?:db|lock)/.exec(name)?.[1];
      const file = path.join(this.directory, name);
      if (base && !keep.has(base) && fs.statSync(file).mtimeMs < Date.now() - 3_600_000) fs.rmSync(file, { force: true });
    }
  }

  // Two connections with one session break each other. The system frees this
  // lock when its process ends, however it ends.
  lock(login) {
    const db = new DatabaseSync(path.join(this.directory, `${login.session}.lock`));
    try { db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE'); } catch { db.close(); return null; }
    return () => { if (db.isOpen) db.close(); };
  }
}

// Baileys logs to stdout, which is the protocol here, and with private data.
export const quiet = logger => ({
  level: 'error', child: () => quiet(logger), trace() {}, debug() {}, info() {}, warn() {},
  error: (fields, text) => logger.warn('baileys_error', { note: String(typeof fields === 'string' ? fields : text ?? '').slice(0, 200) }),
});

// Where HTTPS_PROXY leads, for connections that do not read it themselves.
function proxyAgent(env = process.env) {
  const proxy = env.HTTPS_PROXY;
  if (proxy && !http.setGlobalProxyFromEnv) throw new Refusal(`HTTPS_PROXY needs Node.js 24.14 or later, and this is ${process.version}`);
  return proxy ? new https.Agent({ keepAlive: true, proxyEnv: { HTTPS_PROXY: proxy } }) : null;
}

export async function openDevice({ file, logger, version, getMessage, cachedGroupMetadata, scheduledMessageCache, makeSocket = makeWASocket }) {
  const { state, saveCreds, close } = await useSqliteAuthState({ dbPath: file, driver: 'node:sqlite' });
  fs.chmodSync(file, 0o600);
  const agent = proxyAgent();
  const socket = makeSocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, quiet(logger)) },
    logger: quiet(logger), autoConnect: false, markOnlineOnConnect: false, syncFullHistory: false,
    reconnect: context => (ENDED[context.statusCode] ? false : defaultReconnectPolicy(context)),
    shouldIgnoreJid: jid => Boolean(isJidBroadcast(jid) || isJidNewsletter(jid)),
    ...(getMessage ? { getMessage } : {}), ...(cachedGroupMetadata ? { cachedGroupMetadata } : {}), ...(scheduledMessageCache ? { scheduledMessageCache } : {}),
    ...(version ? { version } : {}), ...(agent ? { agent, fetchAgent: agent, options: { agent } } : {}),
  });
  const save = () => Promise.resolve(saveCreds()).catch(error => logger.error('sign_in_not_saved', { error }));
  socket.ev.on('creds.update', save);
  return {
    socket,
    // How WhatsApp names this account: by private id, and by phone number.
    identity() {
      const me = socket.user ?? {};
      const phone = [me.phoneNumber, me.id].map(plain).map(phoneOf).find(Boolean) ?? null;
      const lid = plain(me.lid) || null;
      const id = lid || plain(me.id);
      return id ? { id, lid, phone, name: me.name || me.verifiedName || phone || id } : null;
    },
    async close() {
      await socket.destroy();
      await save();
      close();
    },
  };
}

// The version of WhatsApp Web in use now, for when the one built in is refused.
export async function currentVersion(fetchVersion = fetchLatestWaWebVersion) {
  const agent = proxyAgent();
  const { version, isLatest } = await fetchVersion(agent ? { agent } : {});
  return isLatest ? version : null;
}
