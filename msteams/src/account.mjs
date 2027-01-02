// SPDX-License-Identifier: AGPL-3.0
// The app as Microsoft knows it: its ids, its credentials and their tokens.
import fs from 'node:fs';
import { constants, createHash, randomUUID, sign, X509Certificate } from 'node:crypto';
import { Refusal } from './bridge.mjs';
import { HOSTS } from './hosts.mjs';
import { isGuid } from './ids.mjs';

export const BOT = 'https://api.botframework.com/.default';
export const GRAPH = 'https://graph.microsoft.com/.default';

const HELP = {
  AADSTS7000215: 'MSTEAMS_CLIENT_SECRET is not a secret of this app. It takes the value of the secret, not its id',
  AADSTS7000222: 'MSTEAMS_CLIENT_SECRET has expired. Create a new one',
  AADSTS700016: 'There is no app MSTEAMS_CLIENT_ID in the tenant MSTEAMS_TENANT_ID',
  AADSTS90002: 'MSTEAMS_TENANT_ID is not a Microsoft 365 tenant',
  AADSTS700027: 'The app does not know the certificate in MSTEAMS_CERTIFICATE',
};
const base64url = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

export class Account {
  #tokens = new Map();

  constructor({ env = process.env, hosts = HOSTS } = {}) {
    this.hosts = hosts;
    this.clientId = env.MSTEAMS_CLIENT_ID?.trim().toLowerCase();
    this.secret = env.MSTEAMS_CLIENT_SECRET?.trim();
    this.tenantId = env.MSTEAMS_TENANT_ID?.trim().toLowerCase();
    this.certificate = env.MSTEAMS_CERTIFICATE?.trim() || null;
    this.port = env.MSTEAMS_PORT?.trim() || null;
    // How Teams names the bot in a chat.
    this.id = `28:${this.clientId}`;
  }

  check() {
    for (const name of ['clientId', 'tenantId']) {
      if (!isGuid(this[name])) throw new Refusal(`${name === 'clientId' ? 'MSTEAMS_CLIENT_ID' : 'MSTEAMS_TENANT_ID'} needs an id such as 1f2e3d4c-5b6a-7980-91a2-b3c4d5e6f708`);
    }
    if (!this.secret) throw new Refusal('MSTEAMS_CLIENT_SECRET is missing');
    if (this.port && !(Number(this.port) > 0 && Number(this.port) < 65_536)) throw new Refusal('MSTEAMS_PORT needs a port number');
  }

  // SharePoint takes only tokens asked for with a certificate.
  async token(scope, { tenant = this.tenantId, certified = false } = {}) {
    const key = `${tenant} ${scope}`;
    const kept = this.#tokens.get(key);
    if (kept && kept.until > Date.now()) return kept.value;
    const asked = { until: Infinity };
    asked.value = this.#ask(scope, tenant, certified).then(({ access_token: token, expires_in: seconds }) => {
      asked.until = Date.now() + Math.max(60, Number(seconds) - 300) * 1000;
      return token;
    });
    this.#tokens.set(key, asked);
    asked.value.catch(() => { if (this.#tokens.get(key) === asked) this.#tokens.delete(key); });
    return asked.value;
  }
  forget(scope) { this.#tokens.delete(`${this.tenantId} ${scope}`); }

  async #ask(scope, tenant, certified) {
    const url = `${this.hosts.login}/${tenant}/oauth2/v2.0/token`;
    const proof = certified
      ? { client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: this.#assertion(url) }
      : { client_secret: this.secret };
    let response;
    try {
      response = await fetch(url, {
        method: 'POST', signal: AbortSignal.timeout(15_000),
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.clientId, scope, ...proof }),
      });
    } catch { throw new Refusal(`${new URL(url).host} could not be reached`); }
    const answer = await response.json().catch(() => ({}));
    if (response.ok && answer.access_token) return answer;
    const code = /AADSTS\d+/.exec(answer.error_description ?? '')?.[0] ?? answer.error ?? response.status;
    // Asking again does not help, unless Microsoft only is busy.
    const status = [400, 401].includes(response.status) && answer.error !== 'temporarily_unavailable' ? 401 : null;
    throw Object.assign(new Refusal(HELP[code] ?? `Microsoft does not sign this app in (${code})`), { status });
  }

  #assertion(url) {
    let pem;
    try { pem = fs.readFileSync(this.certificate, 'utf8'); } catch { throw new Refusal('MSTEAMS_CERTIFICATE could not be read'); }
    const now = Math.floor(Date.now() / 1000);
    const head = { alg: 'PS256', typ: 'JWT', 'x5t#S256': createHash('sha256').update(new X509Certificate(pem).raw).digest('base64url') };
    const claims = { aud: url, iss: this.clientId, sub: this.clientId, jti: randomUUID(), nbf: now - 60, exp: now + 540 };
    const text = `${base64url(head)}.${base64url(claims)}`;
    const signature = sign('sha256', Buffer.from(text), { key: pem, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST });
    return `${text}.${signature.toString('base64url')}`;
  }
}
