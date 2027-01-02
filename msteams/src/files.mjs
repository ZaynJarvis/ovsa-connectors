// SPDX-License-Identifier: AGPL-3.0
// Files that came with messages, and files waiting to be accepted.
import fs from 'node:fs';
import path from 'node:path';
import { BOT, GRAPH } from './account.mjs';
import { Refused } from './api.mjs';
import { fileName, Refusal } from './bridge.mjs';
import { digest } from './ids.mjs';
import { download, hostOf, upload } from './transfer.mjs';

const LARGEST = 100e6;
const TYPES = {
  pdf: 'application/pdf', csv: 'text/csv', txt: 'text/plain', md: 'text/markdown', html: 'text/html', json: 'application/json', zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', mp4: 'video/mp4', mp3: 'audio/mpeg', m4a: 'audio/mp4',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
};
const typeOf = name => TYPES[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
const under = (url, base) => url.startsWith(`${base.replace(/\/+$/, '')}/`);

export class Files {
  #running = new Map();

  constructor({ store, account, media, logger }) { Object.assign(this, { store, account, media, logger }); }

  // Fetches a file once, however often it is asked for.
  async get(chat, ref, file) {
    const safe = fileName(file.name);
    // Another address is another picture. Only documents get a new address each time.
    const target = path.join(this.media, `${digest(chat.id, ref, file.id, file.from === 'drive' ? null : file.url).slice(0, 24)}-${safe}`);
    if (!fs.existsSync(target)) {
      if (!this.#running.has(target)) this.#running.set(target, this.#fetch(chat, file, target).finally(() => this.#running.delete(target)));
      await this.#running.get(target);
    }
    const stored = this.store.done(`type:${target}`);
    const type = stored && stored !== 'application/octet-stream' ? stored : typeOf(safe);
    return { path: target, name: file.name, kind: file.type, mime_type: type, size: fs.statSync(target).size };
  }
  // The address of a document is good for minutes only.
  keep(chat, ref, files) {
    for (const file of files) if (file.from === 'drive') this.get(chat, ref, file).catch(error => this.logger.warn('file_not_fetched', { error }));
  }

  async #fetch(chat, file, target) {
    const { graph } = this.account.hosts;
    let url = file.url;
    let token;
    if (file.from === 'drive') token = await this.#driveToken(url, file.tenant);
    else if (file.from === 'teams') {
      // The bot's token is for Teams alone, and a picture may lie anywhere.
      if (!under(url, new URL(chat.service).origin)) throw new Refusal(`This picture is not kept in Teams: ${url.slice(0, 300)}`);
      token = await this.account.token(BOT);
    } else {
      token = await this.account.token(GRAPH);
      if (file.from === 'share') url = `${graph}/shares/u!${Buffer.from(url).toString('base64url')}/driveItem/content`;
      else if (!under(url, graph)) throw new Refusal('This picture is not kept in Teams');
    }
    try {
      const { type } = await download(url, target, { token, limit: LARGEST, clear: this.account.hosts.clear });
      if (type) this.store.finish(`type:${target}`, type);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      if (file.from === 'share' && [401, 403].includes(error.status)) throw new Refusal('The app may not read files shared in groups and channels. An administrator can allow it with the Graph permission Files.Read.All');
      throw new Refusal([401, 403, 404, 410].includes(error.status) ? 'Teams no longer gives this file out. Ask for it again' : error.message);
    }
  }
  // Until March 2027 an address works by itself. Then it takes a certificate.
  async #driveToken(url, tenant) {
    const open = /[?&]tempauth=/i.test(url);
    if (!this.account.certificate) {
      if (open) return null;
      throw new Refusal('Teams gives out files only to apps with a certificate. Set MSTEAMS_CERTIFICATE');
    }
    try { return await this.account.token(`https://${hostOf(url)}/.default`, { tenant: tenant ?? this.account.tenantId, certified: true }); } catch (error) {
      if (!open) throw error;
      this.logger.warn('file_token_refused', { error });
      return null;
    }
  }

  // Keeps a file until the person it is for accepts it.
  offer(chat, { path: source, name, size }, key) {
    const id = digest(chat.id, key).slice(0, 24);
    fs.copyFileSync(source, path.join(this.media, `offer-${id}`));
    return this.store.finish(`offer:${id}`, { id, chat: chat.id, name, size });
  }
  offered(chat, id) {
    const offer = typeof id === 'string' ? this.store.done(`offer:${id}`) : null;
    return offer?.chat === chat.id && !offer.over ? offer : null;
  }
  async deliver(offer, { uploadUrl, tenantId }) {
    const file = path.join(this.media, `offer-${offer.id}`);
    if (!fs.existsSync(file)) throw new Refusal('the file is no longer kept');
    await upload(uploadUrl, file, { token: await this.#driveToken(uploadUrl, tenantId), clear: this.account.hosts.clear });
  }
  close(offer) {
    fs.rmSync(path.join(this.media, `offer-${offer.id}`), { force: true });
    this.store.finish(`offer:${offer.id}`, { ...offer, over: true });
  }

  prune(before) {
    for (const name of fs.readdirSync(this.media)) {
      const file = path.join(this.media, name);
      if (fs.statSync(file).mtimeMs < before) fs.rmSync(file, { force: true });
    }
  }
}
