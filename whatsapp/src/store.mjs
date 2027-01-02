// SPDX-License-Identifier: AGPL-3.0
// What this device has seen of one account: chats, people, messages and what it
// sent. WhatsApp keeps no history a linked device could ask for later.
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
      CREATE TABLE IF NOT EXISTS inbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, phone TEXT, saved TEXT, push TEXT);
      CREATE INDEX IF NOT EXISTS people_phone ON people (phone);
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY, name TEXT, at INTEGER NOT NULL DEFAULT 0, muted INTEGER NOT NULL DEFAULT 0,
        expires INTEGER NOT NULL DEFAULT 0, left INTEGER NOT NULL DEFAULT 0
      );
      -- state: old (from before, or not for the agent), waiting (to be told later), shown (Core has it)
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY, chat TEXT NOT NULL, ref TEXT NOT NULL, key TEXT NOT NULL, sender TEXT NOT NULL,
        mine INTEGER NOT NULL, at INTEGER NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL, file TEXT, quote TEXT,
        body BLOB, state TEXT NOT NULL, UNIQUE (chat, ref)
      );
      CREATE INDEX IF NOT EXISTS messages_at ON messages (chat, at);
      CREATE TABLE IF NOT EXISTS reactions (
        chat TEXT NOT NULL, ref TEXT NOT NULL, person TEXT NOT NULL, emoji TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (chat, ref, person)
      );
      CREATE TABLE IF NOT EXISTS done (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    this.db.function('fold', { deterministic: true }, fold);
  }

  sql(text) {
    if (!this.#statements.has(text)) this.#statements.set(text, this.db.prepare(text));
    return this.#statements.get(text);
  }

  transaction(work) {
    if (this.db.isTransaction) return work();
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.db.exec('COMMIT'); return result; } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  // Everything received waits here until Core has it, so a crash loses nothing.
  stage(kind, value) { this.sql('INSERT INTO inbox (kind, value) VALUES (?, ?)').run(kind, JSON.stringify(value)); }
  staged() {
    const next = this.sql('SELECT * FROM inbox ORDER BY seq LIMIT 1').get();
    return next ? { seq: next.seq, kind: next.kind, value: JSON.parse(next.value) } : null;
  }
  unstage(seq) { this.sql('DELETE FROM inbox WHERE seq = ?').run(seq); }

  savePerson({ id, phone = null, saved, push }) {
    this.sql(`INSERT INTO people VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET
      phone = coalesce(excluded.phone, phone), saved = coalesce(excluded.saved, saved), push = coalesce(excluded.push, push)`)
      .run(id, phone, saved ?? null, push ?? null);
  }
  person(id) { return row(this.sql('SELECT * FROM people WHERE id = ?').get(id)); }
  personByPhone(phone) {
    return row(this.sql("SELECT * FROM people WHERE phone = ? ORDER BY id LIKE '%@lid' DESC LIMIT 1").get(phone));
  }
  people() { return this.sql('SELECT * FROM people').all().map(row); }

  // WhatsApp told the private id of somebody known by number until now.
  merge(from, to) {
    this.transaction(() => {
      const old = this.person(from);
      if (old) this.savePerson({ ...old, id: to });
      this.sql('DELETE FROM people WHERE id = ?').run(from);
      const chat = this.chat(from);
      if (chat) {
        this.saveChat(to, { name: chat.name, at: chat.at, muted: chat.muted, expires: chat.expires });
        this.sql('DELETE FROM chats WHERE id = ?').run(from);
      }
      this.sql('UPDATE OR IGNORE messages SET chat = ? WHERE chat = ?').run(to, from);
      this.sql('UPDATE messages SET sender = ? WHERE sender = ?').run(to, from);
    });
  }

  saveChat(id, { name, at, muted, expires, left } = {}) {
    this.sql('INSERT OR IGNORE INTO chats (id) VALUES (?)').run(id);
    this.sql(`UPDATE chats SET name = coalesce(?, name), at = max(at, ?), muted = coalesce(?, muted),
      expires = coalesce(?, expires), left = coalesce(?, left) WHERE id = ?`)
      .run(name ?? null, at ?? 0, muted ?? null, expires ?? null, left ?? null, id);
  }
  chat(id) { return row(this.sql('SELECT * FROM chats WHERE id = ?').get(id)); }
  chats() { return this.sql('SELECT * FROM chats WHERE left = 0 ORDER BY at DESC').all().map(row); }

  // The first message with an id stays: a later one with the same id is not it.
  save({ chat, ref, key, sender, mine, at, type, text, file = null, quote = null, body = null, state }) {
    const added = this.sql(`INSERT OR IGNORE INTO messages (chat, ref, key, sender, mine, at, type, text, file, quote, body, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(chat, ref, JSON.stringify(key), sender, mine ? 1 : 0, at, type, text, file && JSON.stringify(file), quote, body, state);
    if (state !== 'quoted') this.saveChat(chat, { at });
    return added.changes > 0;
  }
  #message(found) {
    return found ? { ...found, mine: Boolean(found.mine), key: JSON.parse(found.key), file: found.file ? JSON.parse(found.file) : null } : null;
  }
  message(chat, ref) { return this.#message(this.sql('SELECT * FROM messages WHERE chat = ? AND ref = ?').get(chat, ref)); }
  change(chat, ref, { type, text, file, body, state }) {
    this.sql(`UPDATE messages SET type = coalesce(?, type), text = coalesce(?, text), file = CASE ? WHEN 1 THEN ? ELSE file END,
      body = CASE ? WHEN 1 THEN ? ELSE body END, state = coalesce(?, state) WHERE chat = ? AND ref = ?`)
      .run(type ?? null, text ?? null, file === undefined ? 0 : 1, file ? JSON.stringify(file) : null,
        body === undefined ? 0 : 1, body ?? null, state ?? null, chat, ref);
  }
  // Neither a notice nor a message known only from a quote is the last thing said.
  newest(chat, { mine = null } = {}) {
    return this.#message(this.sql(`SELECT * FROM messages WHERE chat = ? AND type NOT IN ('notice', 'vote') AND state <> 'quoted'
      AND (? IS NULL OR mine = ?) ORDER BY at DESC, seq DESC LIMIT 1`).get(chat, mine === null ? null : 1, mine ? 1 : 0));
  }
  waiting(chat) {
    return this.sql("SELECT * FROM messages WHERE chat = ? AND state = 'waiting' ORDER BY at, seq").all(chat).map(item => this.#message(item));
  }
  drop(chat, ref) { this.sql('DELETE FROM messages WHERE chat = ? AND ref = ?').run(chat, ref); }
  // Newest first, as for a search.
  history(chat, limit) {
    return this.sql("SELECT * FROM messages WHERE chat = ? AND state <> 'quoted' ORDER BY at DESC, seq DESC LIMIT ?")
      .all(chat, limit).map(item => this.#message(item));
  }
  // Muted chats are left out unless one is named.
  search(query, { chat = null, from, to, limit, now = Date.now() }) {
    return this.sql(`SELECT messages.* FROM messages JOIN chats ON chats.id = messages.chat
      WHERE instr(fold(messages.text), ?) > 0 AND messages.type <> 'notice' AND messages.state <> 'quoted' AND messages.at BETWEEN ? AND ?
      AND (messages.chat = ? OR (? IS NULL AND chats.muted <= ?)) ORDER BY messages.at DESC, messages.seq DESC LIMIT ?`)
      .all(fold(query), from, to, chat, chat, now, limit).map(item => this.#message(item));
  }
  speakers(chat) { return this.sql('SELECT DISTINCT sender FROM messages WHERE chat = ?').all(chat).map(item => item.sender); }

  reaction(chat, ref, person) {
    return this.sql('SELECT emoji FROM reactions WHERE chat = ? AND ref = ? AND person = ?').get(chat, ref, person)?.emoji ?? null;
  }
  saveReaction(chat, ref, person, emoji) {
    if (emoji) this.sql('INSERT OR REPLACE INTO reactions VALUES (?, ?, ?, ?, ?)').run(chat, ref, person, emoji, Date.now());
    else this.sql('DELETE FROM reactions WHERE chat = ? AND ref = ? AND person = ?').run(chat, ref, person);
  }

  // What was done under a key, so a repeated request does not do it again.
  done(key) {
    const found = this.sql('SELECT value FROM done WHERE key = ?').get(key);
    return found ? JSON.parse(found.value) : null;
  }
  finish(key, value) { this.sql('INSERT OR REPLACE INTO done VALUES (?, ?, ?)').run(key, JSON.stringify(value), Date.now()); return value; }
  // What Baileys wants to have kept, in the form it asks for it.
  cache(name) {
    const at = key => `${name}:${key}`;
    return {
      get: key => this.done(at(key)) ?? undefined, set: (key, value) => { this.finish(at(key), value); },
      del: key => { this.sql('DELETE FROM done WHERE key = ?').run(at(key)); }, flushAll() {},
    };
  }

  prune(before) {
    this.transaction(() => {
      this.sql('DELETE FROM messages WHERE at < ?').run(before);
      this.sql('DELETE FROM reactions WHERE at < ?').run(before);
      this.sql('DELETE FROM done WHERE at < ?').run(before);
    });
  }

  close() { this.#statements.clear(); if (this.db.isOpen) this.db.close(); }
}
