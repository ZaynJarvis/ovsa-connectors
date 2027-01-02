// SPDX-License-Identifier: AGPL-3.0
// Requests to Teams and Microsoft Graph.
import { setTimeout as sleep } from 'node:timers/promises';
import { BOT } from './account.mjs';
import { Refusal } from './bridge.mjs';

// What Teams asks to have sent again.
const AGAIN = new Set([412, 429, 502, 503, 504]);
const HELP = {
  BotNotInConversationRoster: 'The app is not in this chat',
  ConversationBlockedByUser: 'This person has blocked the app',
  MessageWritesBlocked: 'This person has blocked or removed the app',
  ConversationNotFound: 'Teams does not have this chat',
  ActivityNotFoundInConversation: 'Teams does not have this message',
  BotDisabledByAdmin: 'An administrator has turned the app off',
  MessageSizeTooBig: 'The message is too long for Teams',
};

// Most errors are { error: { code, message } }. Some are a message that is JSON itself.
function problemOf(answer) {
  if (answer?.error) return answer.error;
  let inner = null;
  try { inner = JSON.parse(answer?.message); } catch { /* A plain text, or none. */ }
  return { code: inner?.subCode, message: inner?.details ?? answer?.message };
}

export const retryAfter = response => {
  const value = response.headers.get('retry-after');
  const wait = Number(value) * 1000 || Date.parse(value) - Date.now();
  return value && wait > 0 ? wait : null;
};
// 1, 2, 4, 8 and then 15 seconds, and not all at the same moment.
export const backoff = tries => Math.min(15_000, 1000 * 2 ** tries) * (0.5 + Math.random() / 2);

export class Refused extends Refusal {
  constructor(message, status, code = null) { super(message); Object.assign(this, { status, code }); }
}

export class Api {
  constructor({ account, patience = 25_000, wait = backoff }) { Object.assign(this, { account, patience, wait }); }

  async call(method, url, { body, scope = BOT, patience = this.patience } = {}) {
    const end = Date.now() + patience;
    for (let tries = 0, renewed = false; ; tries += 1) {
      const token = await this.account.token(scope);
      let response;
      try {
        response = await fetch(url, {
          method, signal: AbortSignal.timeout(20_000),
          headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        // A message may have arrived all the same, so it is not sent a second time.
        if (method === 'POST' || Date.now() + 2000 > end) throw new Refusal(`${new URL(url).host} did not answer`);
        await sleep(this.wait(tries));
        continue;
      }
      if (response.ok) return response.json().catch(() => ({}));
      const { code = null, message = '' } = problemOf(await response.json().catch(() => null));
      if (response.status === 401 && !renewed) { renewed = true; this.account.forget(scope); continue; }
      const wait = retryAfter(response) ?? this.wait(tries);
      if (!AGAIN.has(response.status) || Date.now() + wait > end) {
        throw new Refused(HELP[code] ?? `Teams refused this: ${String(message || code || `error ${response.status}`).slice(0, 300)}`, response.status, code);
      }
      await sleep(wait);
    }
  }
}
