// SPDX-License-Identifier: AGPL-3.0
// What this bot has seen: chats, people, messages and what it sent. Teams
// gives a bot no history of its private chats.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const fold = text => String(text ?? '').toLocaleLowerCase();
const row = value => (value ? { ...value } : null);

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
      -- native: the id Teams gives the bot. outside: 1 for a guest or somebody of another organisation
      CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, native TEXT, name TEXT, outside INTEGER);
      CREATE INDEX IF NOT EXISTS people_native ON people (native);
      CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, name TEXT, directory TEXT, read INTEGER NOT NULL DEFAULT 0);
      -- native: where messages go. threads: what Teams wants to hear for a reply in a thread, if it has them here
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, native TEXT NOT NULL, threads TEXT, service TEXT NOT NULL, person TEXT, team TEXT,
        name TEXT, at INTEGER NOT NULL DEFAULT 0, left INTEGER NOT NULL DEFAULT 0
      );
      -- root: the message that starts the thread. state: old (not told), shown (Core has it), sent (by the agent)
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY, chat TEXT NOT NULL, ref TEXT NOT NULL, native TEXT, root TEXT, sender TEXT NOT NULL, at INTEGER NOT NULL,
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

  // Many rows at once: each on its own would wait for the disk.
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.db.exec('COMMIT'); return result; } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  // Everything received waits here until Core has it, so a crash loses nothing.
  stage(value) { this.sql('INSERT INTO inbox (value) VALUES (?)').run(JSON.stringify(value)); }
  staged() {
    const next = this.sql('SELECT * FROM inbox ORDER BY seq LIMIT 1').get();
    return next ? { seq: next.seq, value: JSON.parse(next.value) } : null;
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

  savePerson({ id, native = null, name = null, outside = null }) {
    if (native) this.sql('DELETE FROM people WHERE native = ? AND id <> ?').run(native, id);
    this.sql(`INSERT INTO people VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET native = coalesce(excluded.native, native),
      name = coalesce(excluded.name, name), outside = coalesce(excluded.outside, outside)`).run(id, native, name || null, outside === null ? null : Number(outside));
  }
  person(id) { return row(this.sql('SELECT * FROM people WHERE id = ?').get(id)); }
  personByNative(native) { return row(this.sql('SELECT * FROM people WHERE native = ?').get(native)); }

  saveTeam({ id, name = null, directory = null, read = null }) {
    this.sql(`INSERT INTO teams VALUES (?, ?, ?, coalesce(?, 0)) ON CONFLICT (id) DO UPDATE SET name = coalesce(excluded.name, name),
      directory = coalesce(excluded.directory, directory), read = coalesce(?, read)`).run(id, name || null, directory, read, read);
  }
  team(id) { return row(this.sql('SELECT * FROM teams WHERE id = ?').get(id)); }

  saveChat({ id, kind, native, threads = null, service, person = null, team = null, name = null, at = 0, left = null }) {
    this.sql(`INSERT INTO chats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, coalesce(?, 0)) ON CONFLICT (id) DO UPDATE SET native = excluded.native,
      threads = coalesce(excluded.threads, threads), service = excluded.service, team = coalesce(excluded.team, team),
      name = coalesce(excluded.name, name), at = max(at, excluded.at), left = coalesce(?, left)`)
      .run(id, kind, native, threads, service, person, team, name || null, at, left, left);
    return this.chat(id);
  }
  chat(id) { return row(this.sql('SELECT * FROM chats WHERE id = ?').get(id)); }
  chats() { return this.sql('SELECT * FROM chats WHERE left = 0 ORDER BY at DESC, rowid').all().map(row); }
  changeChat(id, { name = null, left = null }) { this.sql('UPDATE chats SET name = coalesce(?, name), left = coalesce(?, left) WHERE id = ?').run(name, left, id); }
  leaveTeam(team) {
    this.sql('UPDATE chats SET left = 1 WHERE team = ?').run(team);
    this.sql('UPDATE teams SET read = 0 WHERE id = ?').run(team);
  }

  // The first message with an id stays: a later one with the same id is not it.
  save({ chat, ref, native = null, root = null, sender, at, type, text, files = [], quote = null, state }) {
    const added = this.sql(`INSERT OR IGNORE INTO messages (chat, ref, native, root, sender, at, type, text, files, quote, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(chat, ref, native, root, sender, at, type, text, JSON.stringify(files), quote, state);
    this.sql('UPDATE chats SET at = max(at, ?) WHERE id = ?').run(at, chat);
    return added.changes > 0;
  }
  #message(found) { return found ? { ...found, files: JSON.parse(found.files) } : null; }
  message(chat, ref) { return this.#message(this.sql('SELECT * FROM messages WHERE chat = ? AND ref = ?').get(chat, ref)); }
  change(chat, ref, { type = null, text = null, files = null, state = null }) {
    this.sql('UPDATE messages SET type = coalesce(?, type), text = coalesce(?, text), files = coalesce(?, files), state = coalesce(?, state) WHERE chat = ? AND ref = ?')
      .run(type, text, files && JSON.stringify(files), state, chat, ref);
  }
  // The last thing said in a chat, or in one thread of it, by one person if given.
  newest(chat, { thread, sender = null }) {
    return this.#message(this.sql(`SELECT * FROM messages WHERE chat = ? AND type <> 'notice' AND (? IS NULL OR sender = ?)
      AND CASE WHEN ? IS NULL THEN root IS NULL ELSE root = ? OR ref = ? END ORDER BY at DESC, seq DESC LIMIT 1`).get(chat, sender, sender, thread, thread, thread));
  }
  // What stands in the chat itself, newest first. What was said in threads is left out.
  history(chat, limit) {
    return this.sql('SELECT * FROM messages WHERE chat = ? AND root IS NULL ORDER BY at DESC, seq DESC LIMIT ?').all(chat, limit).map(item => this.#message(item));
  }
  thread(chat, root, limit) {
    return this.sql('SELECT * FROM messages WHERE chat = ? AND root = ? ORDER BY at DESC, seq DESC LIMIT ?').all(chat, root, limit).map(item => this.#message(item));
  }
  search(query, { chat = null, from, to, limit }) {
    return this.sql(`SELECT * FROM messages WHERE instr(fold(text), ?) > 0 AND type <> 'notice' AND at BETWEEN ? AND ? AND (? IS NULL OR chat = ?)
      ORDER BY at DESC, seq DESC LIMIT ?`).all(fold(query), from, to, chat, chat, limit).map(item => this.#message(item));
  }
  speakers(chat) { return this.sql('SELECT DISTINCT sender FROM messages WHERE chat = ?').all(chat).map(item => item.sender); }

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
