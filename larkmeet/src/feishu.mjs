// SPDX-License-Identifier: AGPL-3.0
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export function fromEnv(env = process.env) {
  const list = k => (env[k] || '').split(',').map(v => v.trim()).filter(Boolean);
  return validate({ name: env.LARKMEET_NAME, profile: env.LARKMEET_LARK_PROFILE || undefined,
    larkCli: env.LARKMEET_LARK_CLI || 'lark-cli', appId: env.LARKMEET_APP_ID,
    ownerId: env.LARKMEET_OWNER_OPEN_ID, appSecret: env.LARKMEET_APP_SECRET,
    speechKey: env.OV_SUPERAGENT_VOLC_SPEECH_API_KEY, speaker: env.LARKMEET_SPEAKER || undefined,
    aliases: list('LARKMEET_ALIASES'), hotwords: list('LARKMEET_HOTWORDS'),
    prefetch: env.LARKMEET_PREFETCH === '1' });
}

export function validate(cfg) {
  for (const key of ['ownerId', 'speechKey', 'name', ...(cfg.profile ? [] : ['appId', 'appSecret'])]) {
    if (typeof cfg[key] !== 'string' || !cfg[key].trim()) throw new Error('missing setting');
  }
  if (!/^ou_[A-Za-z0-9_-]+$/.test(cfg.ownerId) || !(cfg.profile ? /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(cfg.profile) : /^cli_[A-Za-z0-9_-]+$/.test(cfg.appId))
      || cfg.name.length > 40) throw new Error('invalid meeting binding');
  return cfg;
}

// Bot-only Feishu tenant credentials, explicitly supplied during setup.
// No command execution, generic URL proxy, user token, message API or join operation.
export class Feishu {
  constructor(config, fetchImpl = globalThis.fetch) {
    this.cfg = validate(config);
    this.fetch = fetchImpl;
    this.expires = 0;
  }

  async call(route, init) {
    const res = await this.fetch('https://open.feishu.cn/open-apis/' + route,
      { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('meeting service unavailable');
    const data = await res.json();
    if (data.code !== 0) throw new Error('meeting authorization or permission check failed');
    return data;
  }

  async get(route, query) {
    if (Date.now() >= this.expires) {
      const auth = await this.call('auth/v3/tenant_access_token/internal', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ app_id: this.cfg.appId, app_secret: this.cfg.appSecret }),
      });
      if (!auth.tenant_access_token) throw new Error('missing bot credentials');
      this.token = auth.tenant_access_token;
      this.expires = Date.now() + Math.max(0, (Number(auth.expire) || 0) - 90) * 1000;
    }
    try {
      return (await this.call('vc/v1/' + route + '?' + new URLSearchParams(query),
        { headers: { Authorization: 'Bearer ' + this.token } })).data;
    } catch (error) {
      this.expires = 0;
      throw error;
    }
  }

  async active() {
    const result = await this.get('bots/user_active_meeting', { user_id: this.cfg.ownerId });
    return [...new Set((result?.meetings ?? []).map(m => String(m.meeting_id ?? m.id ?? ''))
      .filter(id => /^\d{1,32}$/.test(id)))];
  }

  async participants(id) {
    const data = await this.get('meetings/' + encodeURIComponent(id),
      { with_participants: 'true', user_id_type: 'open_id' });
    return data?.meeting?.participants ?? [];
  }

  async endpoint(id) {
    const data = await this.get('realtime/endpoint', { meeting_id: id });
    const address = data?.websocket_url ?? data?.ws_url ?? data?.url;
    if (!address || new URL(address).protocol !== 'wss:') throw new Error('no meeting audio');
    return address;
  }
}

// The same questions asked through lark-cli, as the bot of one of its profiles:
// the app secret stays where lark-cli keeps it.
export class LarkCliFeishu extends Feishu {
  constructor(config, run = promisify(execFile)) {
    super(config);
    this.run = run;
  }

  async get(route, query) {
    const { stdout } = await this.run(this.cfg.larkCli, ['--profile', this.cfg.profile, 'api', 'GET', `/open-apis/vc/v1/${route}`,
      '--params', JSON.stringify(query), '--as', 'bot', '--format', 'json'], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
    const answer = JSON.parse(stdout);
    if (!answer.ok) throw new Error('meeting authorization or permission check failed');
    return answer.data;
  }
}

export const connectFeishu = (config) => (config.profile ? new LarkCliFeishu(config) : new Feishu(config));
