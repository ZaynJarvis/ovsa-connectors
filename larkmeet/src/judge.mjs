// SPDX-License-Identifier: AGPL-3.0

// Words heard while the bot speaks: meant for it, or a television, a side talk,
// a word of thanks? One small model says which, in about half a second.
const ARK_URL = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
export const DEFAULT_MODEL = 'doubao-seed-2-0-mini-260428';
const TIMEOUT_MS = 1_500;

export function prompt({ name, saying, recent, text }) {
  return [
    { role: 'system', content: `会议助手“${name}”正在说话，麦克风又收到一句话（语音识别，可能有错字，也可能只有前半句）。判断这句话是不是在对助手说、需要它停下来听。
是：向助手提问、交代或纠正事情，接着它或之前的话题说，叫它停。
否：电视或广播的声音，和旁人的闲聊，自言自语，只是附和或道谢，意思不明的碎片。
只回答“是”或“否”。` },
    { role: 'user', content: `之前听到的话：\n${recent.join('\n') || '（无）'}\n\n助手正在说：${saying}\n\n刚收到：${text}` },
  ];
}

export function createJudge({ apiKey, model = DEFAULT_MODEL, name, fetchImpl = globalThis.fetch }) {
  return async (heard) => {
    const response = await fetchImpl(ARK_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages: prompt({ name, ...heard }), thinking: { type: 'disabled' }, temperature: 0, max_tokens: 4 }),
    });
    if (!response.ok) throw new Error(`barge-in check HTTP ${response.status}`);
    const answer = String((await response.json()).choices?.[0]?.message?.content ?? '').trim();
    if (!/^[是否]/.test(answer)) throw new Error('barge-in check gave no answer');
    return answer.startsWith('是');
  };
}
