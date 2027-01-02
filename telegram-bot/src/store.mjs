// SPDX-License-Identifier: AGPL-3.0
// What this bot has seen: chats, people, messages and what it sent. Telegram
// gives a bot no history.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const fold = text => String(text ?? '').toLocaleLowerCase();
const row = value => (value ? { ...value } : null);
// A group that became a supergroup still has what was said before.
const SAME = '(SELECT id FROM chats WHERE id = ? OR moved = ?)';

export class Store {
  #statements = new Map();

  constructor(file) {
    this.db = new DatabaseSync(file);
    fs.chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS inbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      -- also channels and groups that write in their own name
      CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, name TEXT, username TEXT, bot INTEGER NOT NULL DEFAULT 0);
      -- moved: the chat a group became when Telegram made it a supergroup
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT, at INTEGER NOT NULL DEFAULT 0, left INTEGER NOT NULL DEFAULT 0, moved TEXT
      );
      CREATE TABLE IF NOT EXISTS topics (chat TEXT NOT NULL, id TEXT NOT NULL, name TEXT, PRIMARY KEY (chat, id));
      -- people who left a group they had written in
      CREATE TABLE IF NOT EXISTS gone (chat TEXT NOT NULL, person TEXT NOT NULL, PRIMARY KEY (chat, person));
      -- number: Telegram's own, or the last one before a click. root: the topic, or the post of a channel that this is a comment on. state: old (not told), shown (Core has it), part (of an album), sent (by the agent)
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY, chat TEXT NOT NULL, ref TEXT NOT NULL, number INTEGER NOT NULL DEFAULT 0, root TEXT, sender TEXT NOT NULL, at INTEGER NOT NULL,
        type TEXT NOT NULL, text TEXT NOT NULL, files TEXT NOT NULL DEFAULT '[]', quote TEXT, state TEXT NOT NULL, UNIQUE (chat, ref)
      );
      CREATE INDEX IF NOT EXISTS messages_at ON messages (chat, at);
      CREATE TABLE IF NOT EXISTS done (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    this.db.function('fold', { deterministic: true }, fold);
  }

  sql(text) {
    if (!this.#statements.has(text)) this.#statements.set(text, this.db.prepare(text));
    return this.#statements.get(text);
  }

  // Updates wait here until Core has them. Telegram drops them once it is asked
  // for later ones, so they are kept in one go with where to go on.
  take(updates, offset) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const update of updates) this.sql('INSERT INTO inbox (value) VALUES (?)').run(JSON.stringify(update));
      this.set('offset', offset);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  staged() {
    const next = this.sql('SELECT * FROM inbox ORDER BY seq LIMIT 1').get();
    return next ? { seq: next.seq, value: JSON.parse(next.value) } : null;
  }
  // The other pictures and files of an album. Each is a message of its own.
  stagedAlbum(chat, album) {
    return this.sql(`SELECT * FROM inbox WHERE coalesce(value ->> '$.message.media_group_id', value ->> '$.channel_post.media_group_id') = ?
      AND coalesce(value ->> '$.message.chat.id', value ->> '$.channel_post.chat.id') = ? ORDER BY seq`).all(album, chat).map(one => ({ seq: one.seq, value: JSON.parse(one.value) }));
  }
  unstage(seq) { this.sql('DELETE FROM inbox WHERE seq = ?').run(seq); }

  setting(key) {
    const found = this.sql('SELECT value FROM settings WHERE key = ?').get(key);
    return found ? JSON.parse(found.value) : null;
  }
  set(key, value) {
    if (value === null) this.sql('DELETE FROM settings WHERE key = ?').run(key);
    else this.sql('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(key, JSON.stringify(value));
  }

  savePerson({ id, name = null, username = null, bot = false }) {
    // A username can pass from one person to another.
    if (username) this.sql('UPDATE people SET username = NULL WHERE username = ? COLLATE NOCASE AND id <> ?').run(username, id);
    this.sql(`INSERT INTO people VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = coalesce(excluded.name, name), username = excluded.username`)
      .run(id, name || null, username, Number(bot));
  }
  person(id) { return row(this.sql('SELECT * FROM people WHERE id = ?').get(id)); }
  personByUsername(username) { return row(this.sql('SELECT * FROM people WHERE username = ? COLLATE NOCASE').get(username)); }

  saveChat({ id, kind, name = null, left = null }) {
    this.sql(`INSERT INTO chats (id, kind, name, left) VALUES (?, ?, ?, coalesce(?, 0)) ON CONFLICT (id) DO UPDATE SET kind = excluded.kind,
      name = coalesce(excluded.name, name), left = coalesce(?, left)`).run(id, kind, name || null, left, left);
    return this.chat(id);
  }
  chat(id) { return row(this.sql('SELECT * FROM chats WHERE id = ?').get(id)); }
  chats() { return this.sql('SELECT * FROM chats WHERE left = 0 AND moved IS NULL ORDER BY at DESC, rowid').all().map(row); }
  changeChat(id, { left = null, moved = null }) { this.sql('UPDATE chats SET left = coalesce(?, left), moved = coalesce(?, moved) WHERE id = ?').run(left, moved, id); }

  saveTopic({ chat, id, name = null }) {
    this.sql('INSERT INTO topics VALUES (?, ?, ?) ON CONFLICT (chat, id) DO UPDATE SET name = coalesce(excluded.name, name)').run(chat, id, name || null);
  }
  topic(chat, id) { return row(this.sql('SELECT * FROM topics WHERE chat = ? AND id = ?').get(chat, id)); }
  leave(chat, person) { this.sql('INSERT OR IGNORE INTO gone VALUES (?, ?)').run(chat, person); }
  enter(chat, person) { this.sql(`DELETE FROM gone WHERE chat IN ${SAME} AND person = ?`).run(chat, chat, person); }
  hasLeft(chat, person) { return Boolean(this.sql(`SELECT 1 FROM gone WHERE chat IN ${SAME} AND person = ?`).get(chat, chat, person)); }
  topics(chat) { return this.sql('SELECT * FROM topics WHERE chat = ? ORDER BY rowid DESC').all(chat).map(row); }

  save({ chat, ref, number = 0, root = null, sender, at, type, text, files = [], quote = null, state }) {
    const added = this.sql(`INSERT OR IGNORE INTO messages (chat, ref, number, root, sender, at, type, text, files, quote, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(chat, ref, number, root, sender, at, type, text, JSON.stringify(files), quote, state);
    this.sql('UPDATE chats SET at = max(at, ?) WHERE id = ?').run(at, chat);
    return added.changes > 0;
  }
  #message(found) { return found ? { ...found, files: JSON.parse(found.files) } : null; }
  message(chat, ref) { return this.#message(this.sql('SELECT * FROM messages WHERE chat = ? AND ref = ?').get(chat, ref)); }
  change(chat, ref, { type = null, text = null, files = null, state = null }) {
    this.sql('UPDATE messages SET type = coalesce(?, type), text = coalesce(?, text), files = coalesce(?, files), state = coalesce(?, state) WHERE chat = ? AND ref = ?')
      .run(type, text, files && JSON.stringify(files), state, chat, ref);
  }
  // The last thing said in a chat, or in one topic of it, by one person if given.
  newest(chat, { root, sender = null }) {
    return this.#message(this.sql(`SELECT * FROM messages WHERE chat = ? AND type <> 'notice' AND state <> 'part' AND (? IS NULL OR sender = ?)
      AND root IS ? ORDER BY at DESC, number DESC, seq DESC LIMIT 1`).get(chat, sender, sender, root));
  }
  // Newest first, as for a search.
  history(chat, limit) {
    return this.sql(`SELECT * FROM messages WHERE chat IN ${SAME} AND state <> 'part' ORDER BY at DESC, number DESC, seq DESC LIMIT ?`).all(chat, chat, limit).map(item => this.#message(item));
  }
  topicHistory(chat, root, limit) {
    return this.sql("SELECT * FROM messages WHERE chat = ? AND (root = ? OR ref = ?) AND state <> 'part' ORDER BY at DESC, number DESC, seq DESC LIMIT ?").all(chat, root, root, limit).map(item => this.#message(item));
  }
  search(query, { chat = null, root = null, from, to, limit }) {
    return this.sql(`SELECT * FROM messages WHERE instr(fold(text), ?) > 0 AND type <> 'notice' AND state <> 'part' AND at BETWEEN ? AND ?
      AND (? IS NULL OR chat IN ${SAME}) AND (? IS NULL OR (chat = ? AND (root = ? OR ref = ?))) ORDER BY at DESC, number DESC, seq DESC LIMIT ?`)
      .all(fold(query), from, to, chat, chat, chat, root, chat, root, root, limit).map(item => this.#message(item));
  }
  speakers(chat) { return this.sql(`SELECT sender FROM messages WHERE chat IN ${SAME} GROUP BY sender ORDER BY max(at) DESC`).all(chat, chat).map(item => item.sender); }

  // What was done under a key, so a repeated request does not do it again.
  done(key) {
    const found = this.sql('SELECT value FROM done WHERE key = ?').get(key);
    return found ? JSON.parse(found.value) : null;
  }
  finish(key, value) { this.sql('INSERT OR REPLACE INTO done VALUES (?, ?, ?)').run(key, JSON.stringify(value), Date.now()); return value; }

  prune(before) {
    this.sql('DELETE FROM messages WHERE at < ?').run(before);
    this.sql('DELETE FROM done WHERE at < ?').run(before);
  }

  close() { this.#statements.clear(); if (this.db.isOpen) this.db.close(); }
}
