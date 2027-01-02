// SPDX-License-Identifier: AGPL-3.0
// Files that came with messages, and how to send one.
import fs from 'node:fs';
import path from 'node:path';
import { fileName, Refusal } from './bridge.mjs';
import { digest } from './ids.mjs';

const TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
};

export class Files {
  #running = new Map();

  constructor({ store, api, media }) { Object.assign(this, { store, api, media }); }

  // Fetches a file once, however often it is asked for.
  async get(file) {
    const safe = fileName(file.name);
    const target = path.join(this.media, `${digest(file.unique).slice(0, 24)}-${safe}`);
    if (!fs.existsSync(target)) {
      if (file.size > 20e6) throw new Refusal('Telegram gives bots files of at most 20 MB');
      if (!this.#running.has(target)) this.#running.set(target, this.api.download(file.file, target).finally(() => this.#running.delete(target)));
      const source = await this.#running.get(target);
      if (!file.mime) this.store.finish(`type:${target}`, TYPES[path.extname(source).toLowerCase()] ?? null);
    }
    const type = file.mime ?? this.store.done(`type:${target}`) ?? TYPES[path.extname(safe).toLowerCase()] ?? 'application/octet-stream';
    return { path: target, name: file.name, kind: file.type, mime_type: type, size: fs.statSync(target).size };
  }

  prune(before) {
    for (const name of fs.readdirSync(this.media)) {
      const file = path.join(this.media, name);
      if (fs.statSync(file).mtimeMs < before) fs.rmSync(file, { force: true });
    }
  }
}

// Each kind has a method of its own, and shows as what it is. Anything can also go
// as a document.
const KINDS = [
  { pattern: /\.(jpe?g|png|webp)$/i, method: 'sendPhoto', field: 'photo', type: 'image', words: 'picture', limit: 10e6 },
  { pattern: /\.gif$/i, method: 'sendAnimation', field: 'animation', type: 'video', words: 'GIF' },
  { pattern: /\.mp4$/i, method: 'sendVideo', field: 'video', type: 'video', words: 'video' },
  { pattern: /\.(ogg|oga|opus)$/i, method: 'sendVoice', field: 'voice', type: 'audio', words: 'voice message' },
  { pattern: /\.(mp3|m4a)$/i, method: 'sendAudio', field: 'audio', type: 'audio', words: 'audio' },
];
export const waysToSend = ({ name, size }) => [
  ...KINDS.filter(({ pattern, limit = 50e6 }) => pattern.test(name) && size <= limit), { method: 'sendDocument', field: 'document', type: 'file', words: 'file' },
];
