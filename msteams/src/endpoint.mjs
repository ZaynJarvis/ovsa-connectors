// SPDX-License-Identifier: AGPL-3.0
// The other way to be reached: Teams posts to an address that leads here, such
// as a tunnel. Each request carries a token signed by Microsoft.
import http from 'node:http';
import { createPublicKey, verify } from 'node:crypto';
import { Refusal } from './bridge.mjs';

const ISSUER = 'https://api.botframework.com';
const LARGEST = 2e6;
const SLACK = 300;

const read = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
const plain = url => String(url ?? '').replace(/\/+$/, '').toLowerCase();

export class Endpoint {
  #keys = { at: 0, byId: new Map() };

  constructor({ account, logger, deliver }) { Object.assign(this, { account, logger, deliver }); }

  async start() {
    this.server = http.createServer((request, response) => {
      const answer = (status, body) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(body === undefined ? '' : JSON.stringify(body));
      };
      this.#serve(request).then(({ status, body }) => answer(status, body), error => {
        this.logger.error('not_received', { error });
        answer(500);
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', () => reject(new Refusal(`Port ${this.account.port} is in use`)));
      this.server.listen(Number(this.account.port), '127.0.0.1', resolve);
    });
  }
  stop() { this.server?.close(); this.server?.closeAllConnections(); }

  async #serve(request) {
    if (request.method !== 'POST' || new URL(request.url, 'http://localhost').pathname !== '/api/messages') return { status: 404 };
    const chunks = [];
    let size = 0;
    for await (const chunk of request) if ((size += chunk.length) <= LARGEST) chunks.push(chunk);
    if (size > LARGEST) return { status: 413 };
    let activity;
    try { activity = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return { status: 400 }; }
    const token = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (!token || !await this.#genuine(token, activity)) return { status: 401 };
    return this.deliver(activity);
  }

  async #genuine(token, activity) {
    const [head, body, signature] = token.split('.');
    let claims;
    let header;
    try { header = read(head); claims = read(body); } catch { return false; }
    const now = Date.now() / 1000;
    if (header.alg !== 'RS256' || claims.iss !== ISSUER || String(claims.aud).toLowerCase() !== this.account.clientId) return false;
    if (!(claims.exp > now - SLACK) || claims.nbf > now + SLACK) return false;
    if (!plain(claims.serviceurl) || plain(claims.serviceurl) !== plain(activity.serviceUrl)) return false;
    const key = await this.#key(header.kid);
    return Boolean(key) && verify('RSA-SHA256', Buffer.from(`${head}.${body}`), key, Buffer.from(signature ?? '', 'base64url'));
  }
  async #key(id) {
    const age = Date.now() - this.#keys.at;
    if (age > 86_400_000 || (!this.#keys.byId.has(id) && age > 60_000)) {
      const get = async url => (await fetch(url, { signal: AbortSignal.timeout(10_000) })).json();
      const { keys } = await get((await get(this.account.hosts.keys)).jwks_uri);
      const usable = keys.filter(key => key.kty === 'RSA' && (!key.endorsements || key.endorsements.includes('msteams')));
      this.#keys = { at: Date.now(), byId: new Map(usable.map(key => [key.kid, createPublicKey({ key, format: 'jwk' })])) };
    }
    return this.#keys.byId.get(id);
  }
}
