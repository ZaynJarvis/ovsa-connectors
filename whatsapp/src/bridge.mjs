// SPDX-License-Identifier: AGPL-3.0
// The connector side of protocol 0.2: requests arrive on stdin, results and
// events leave on stdout, one JSON object per line. Logs are JSON lines on stderr.

const PROTOCOL = '0.2';

// The text of a Refusal reaches the agent or the person setting this up. Any
// other error is only named, since its text may hold an address or a key.
export class Refusal extends Error {}

export const describe = error => (error instanceof Refusal ? error.message
  : [error?.name ?? 'Error', error?.output?.statusCode ?? error?.code].filter(Boolean).join(' '));

export function createLogger(stream = process.stderr) {
  const at = level => (message, { error, ...fields } = {}) => {
    stream.write(`${JSON.stringify({ level, message, ...fields, ...(error ? { error: describe(error) } : {}) })}\n`);
  };
  return { info: at('info'), warn: at('warn'), error: at('error') };
}

// The lines of a stream. Node's readline also cuts at U+2028, which JSON may hold.
async function* linesOf(input) {
  let rest = '';
  input.setEncoding('utf8');
  for await (const chunk of input) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    yield* lines;
  }
}

// What of a list of messages an answer can hold. Core takes up to a megabyte.
export function page(rows, limit) {
  let room = 900_000;
  const end = rows.slice(0, limit).findIndex(row => (room -= Buffer.byteLength(JSON.stringify(row))) < 0);
  const messages = rows.slice(0, end < 0 ? limit : end);
  return { messages, has_more: messages.length < rows.length };
}

// The time a search is about, in milliseconds.
export const period = ({ start, end }) => ({ from: Date.parse(start) || 0, to: Date.parse(end) || Number.MAX_SAFE_INTEGER });

// A name from outside as the name of a file here, with its ending. A disk takes 255 bytes.
export function fileName(name) {
  const letters = [...name.replace(/[^\p{L}\p{N} ._()-]/gu, '_')];
  while (Buffer.byteLength(letters.join('')) > 200) letters.shift();
  return letters.join('') || 'file';
}

// Runs one client until Core says stop or goes away. The client answers check,
// start(emit, fail), pause and stop, and has one function per action and query
// in `operations`.
export async function serve({ manifest, client, logger, input = process.stdin, output = process.stdout }) {
  const send = message => new Promise((resolve, reject) => {
    output.write(`${JSON.stringify({ protocol_version: PROTOCOL, ...message })}\n`, error => (error ? reject(error) : resolve()));
  });
  const emit = event => send({ type: 'EVENT', connector: manifest.name, instance: manifest.name, ...event });
  const fail = async error => {
    await send({ type: 'STATUS', connector: manifest.name, status: 'failed', detail: { error } });
    await client.stop();
    process.exit(1);
  };
  async function run({ type, protocol_version, operation, payload }) {
    if (type !== 'REQUEST' || protocol_version !== PROTOCOL) throw new Refusal(`This connector speaks protocol ${PROTOCOL}`);
    switch (operation) {
      case 'spec': return { manifest };
      case 'check': return client.check();
      case 'start': return client.start(emit, fail);
      case 'pause': return client.pause();
      case 'stop': return client.stop();
      case 'action': {
        const handler = Object.hasOwn(client.operations, payload?.name) ? client.operations[payload.name] : null;
        if (handler) return handler(payload.input ?? {});
      }
    }
    throw new Refusal('This connector has no such operation');
  }
  async function respond(item) {
    const result = { type: 'RESULT', request_id: item.id };
    try { await send({ ...result, ok: true, result: await run(item) ?? {} }); } catch (error) {
      if (!(error instanceof Refusal)) logger.warn('request_failed', { operation: item.payload?.name ?? item.operation, error });
      const text = error instanceof Refusal ? error.message : `${manifest.name} request failed (${describe(error)})`;
      await send({ ...result, ok: false, error: text });
    }
  }
  for await (const line of linesOf(input)) {
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    if (!item?.id) continue;
    // Actions run side by side; the lifecycle keeps its order.
    if (item.operation === 'action') { void respond(item).catch(() => {}); continue; }
    await respond(item);
    if (item.operation === 'stop') break;
  }
  await client.stop();
}
