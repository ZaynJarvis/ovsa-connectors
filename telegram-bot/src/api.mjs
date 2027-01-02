// SPDX-License-Identifier: AGPL-3.0
// Requests to Telegram. The address of each holds the bot's token, so nothing of
// a failed request is passed on but what Telegram says about it.
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { Refusal } from './bridge.mjs';

// Doing one of these twice shows. Anything else can be asked for again.
const ONCE = /^(send(?!ChatAction)|create)/;
const HELP = [
  [/bot was blocked by the user/i, 'This person has blocked the bot'],
  [/user is deactivated/i, 'This account no longer exists'],
  [/bot was kicked|bot is not a member/i, 'The bot is no longer in this chat'],
  [/REACTION_INVALID/i, 'This reaction is not allowed in this chat'],
  [/file is too big/i, 'Telegram gives bots files of at most 20 MB'],
  [/message can't be deleted/i, 'Telegram takes back only what was sent in the last 48 hours'],
];

// 1, 2, 4, 8 and then 15 seconds, and not all at the same moment.
export const backoff = tries => Math.min(15_000, 1000 * 2 ** tries) * (0.5 + Math.random() / 2);

export class Refused extends Refusal {
  constructor({ error_code: code, description = '', parameters = {} }) {
    super(HELP.find(([pattern]) => pattern.test(description))?.[1] ?? `Telegram refused this: ${String(description || `error ${code}`).slice(0, 300)}`);
    Object.assign(this, { code, description, moved: parameters.migrate_to_chat_id ?? null });
  }
}

async function bodyOf(params, file) {
  if (!file) return { headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) };
  const form = new FormData();
  for (const [name, value] of Object.entries(params)) form.set(name, typeof value === 'object' ? JSON.stringify(value) : String(value));
  form.set(file.field, await fs.openAsBlob(file.path), file.name);
  return { body: form };
}

export class Api {
  #token;
  #host;
  constructor({ token, host, wait = backoff }) { this.#token = token; this.#host = host; this.wait = wait; }

  // patience: how long to go on asking when Telegram is busy or cannot be reached.
  async call(method, params = {}, { file = null, signal, timeout = 30_000, patience = 20_000 } = {}) {
    const end = Date.now() + patience;
    const once = ONCE.test(method);
    for (let tries = 0; ; tries += 1) {
      const limit = AbortSignal.timeout(timeout);
      let answer;
      try {
        const response = await fetch(`${this.#host}/bot${this.#token}/${method}`, { method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit, ...await bodyOf(params, file) });
        answer = await response.json();
      } catch {
        // A message may have arrived all the same, so it is not sent a second time.
        const wait = this.wait(tries);
        if (signal?.aborted || once || Date.now() + wait > end) throw new Refusal('Telegram did not answer');
        await sleep(wait, undefined, { signal });
        continue;
      }
      if (answer.ok) return answer.result;
      const { error_code: code, parameters } = answer;
      const wait = code === 429 ? (parameters?.retry_after ?? 1) * 1000 : code >= 500 && !once ? this.wait(tries) : null;
      if (wait === null || Date.now() + wait > end) throw new Refused(answer);
      await sleep(wait, undefined, { signal });
    }
  }

  async download(id, target) {
    const { file_path: file } = await this.call('getFile', { file_id: id });
    const partial = `${target}.part`;
    try {
      const response = await fetch(`${this.#host}/file/bot${this.#token}/${file}`, { redirect: 'error', signal: AbortSignal.timeout(90_000) });
      if (!response.ok) throw new Error();
      await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(partial, { mode: 0o600 }));
    } catch {
      fs.rmSync(partial, { force: true });
      throw new Refusal('Telegram did not hand over the file');
    }
    fs.renameSync(partial, target);
    return file;
  }
}
