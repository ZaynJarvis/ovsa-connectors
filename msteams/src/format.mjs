// SPDX-License-Identifier: AGPL-3.0
// From the agent's Markdown to what Teams takes: its extended Markdown, which has
// tables, code and lists but no HTML, and cards to choose from.

const tidy = text => String(text).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008]/g, '');
const escapeTags = text => text.replace(/<(?=[a-z/!?])/gi, '&lt;');
// $x^2$ is a formula, $5 is not.
const MONEY = /\\\$|\$\$[\s\S]+?\$\$|\$(?![\s\d])(?:\\.|[^$\n\\])*?(?<!\s)\$(?!\d)|\$/g;

const START = /^\s*(?:[-*+]\s|\d{1,9}[.)]\s|#{1,6}\s|>|\||(?:[-*_]\s*){3,}$|\u0000F)/;
const ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s/;
const unquote = line => line.replace(/^\s*>\s?/, '');

// Teams runs the lines of a paragraph together, where a chat means them to stand.
function keepLines(text) {
  const all = text.split('\n');
  return all.map((line, index) => {
    const next = all[index + 1];
    if (!line.trim() || !next?.trim()) return line;
    const quoted = line.trimStart().startsWith('>') && next.trimStart().startsWith('>');
    const [here, there] = quoted ? [unquote(line), unquote(next)] : [line, next];
    const apart = `${line}\n${quoted ? '>' : ''}`;
    // A rule right below a text would make a heading of it.
    if (here.trim() && /^\s*-{3,}\s*$/.test(there)) return apart;
    if (!here.trim() || !there.trim() || START.test(there) || /^\s*(?:#{1,6}\s|\||\u0000F|-{3,}\s*$)/.test(here)) return line;
    if (ITEM.test(here) && !/^\s/.test(there)) return apart;
    return /(?: {2}|\\)$/.test(line) ? line : `${line}  `;
  }).join('\n');
}

// What a line begins with in a list or in a quote: where something starts, and below.
const PLACE = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+|>\s*)*/;
const BELOW = /^[\s>]*/;
// ```sh ~/.profile opens a block of code, ```npm i``` is code on one line.
const FENCE = /^(?:`{3,}(?=[^`]*$)|~{3,}(?!.*~~))/;
const DIVIDER = /^(?=.*\|)\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/;
const CODE = /(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
// The cells of a row. Where there are more of them than columns, a "|" in code or in
// a formula was none.
const between = line => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/);
function cellsIn(line, columns) {
  const cells = between(line);
  const whole = part => part.replace(/(?<!\\)\|/g, '\\|');
  return cells.length > columns ? between(line.replace(CODE, whole).replace(MONEY, whole)) : cells;
}
// How many columns the table has that begins here, or 0.
function tableAt(lines, at) {
  const [head, divider] = [lines[at].replace(PLACE, ''), (lines[at + 1] ?? '').replace(BELOW, '').trimEnd()];
  if (!head.includes('|') || !DIVIDER.test(divider)) return 0;
  const columns = between(divider).length;
  return cellsIn(head, columns).length === columns ? columns : 0;
}
// Teams drops the cells that are too many. What is left over goes into the last one.
function rowOf(line, columns, [place] = BELOW.exec(line)) {
  const row = line.slice(place.length);
  if (between(row).length <= columns) return line;
  const cells = cellsIn(row, columns);
  return `${place}| ${[...cells.slice(0, columns - 1), cells.slice(columns - 1).join('\\|')].map(cell => cell.trim()).join(' | ')} |`;
}

// In Markdown, marks between a letter and a sign are none: **重点：**内容, 用**`npm`**装.
// A space makes them count. Among Latin letters and numbers they may be arithmetic:
// 10**-3, a*(b+c)*d.
const MARKED = /https?:\/\/\S+|(?<![*~\\])(\*{1,3}|~~)(?=[^\s*~])(.*?[^\s*~\\])\1(?![*~])/g;
const CJK = /[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Hang}]/u;
const first = part => [...part.slice(0, 2)][0] ?? '';
const last = part => [...part.slice(-2)].at(-1) ?? '';
const makeRoom = text => text.replace(MARKED, (all, mark, inner, at) => {
  if (!mark) return all;
  const room = (letter, sign) => (/[\p{L}\p{N}]/u.test(letter) && /[\p{P}\p{S}\u0000]/u.test(sign) && (sign > '\u007f' || (mark !== '*' && CJK.test(letter))) ? ' ' : '');
  return room(last(text.slice(0, at)), first(inner)) + all + room(first(text.slice(at + all.length)), last(inner));
});

const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tagOf = name => `<at>${name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</at>`;

// Each of the people is mentioned where the text has @name, or else in front. `called`
// is the name the text may have for them.
export function toTeams(markdown, people = []) {
  const kept = [];
  const keep = (text, sign = '') => `\u0000${sign}${kept.push(text) - 1}\u0000`;
  const source = tidy(markdown).split('\n');
  const out = [];
  for (let index = 0; index < source.length; index += 1) {
    const [place] = PLACE.exec(source[index]);
    const fence = FENCE.exec(source[index].slice(place.length))?.[0];
    const columns = fence ? 0 : tableAt(source, index);
    if (columns) {
      // An empty line before and after: what follows would be one more row.
      const gap = line => { if (line?.replace(BELOW, '')) out.push(place.includes('>') ? '>' : ''); };
      gap(out.at(-1));
      out.push(rowOf(source[index], columns, [place]), source[index + 1]);
      for (index += 2; source[index]?.includes('|') && !ITEM.test(source[index].replace(BELOW, '')); index += 1) out.push(rowOf(source[index], columns));
      gap(source[index]);
      index -= 1;
      continue;
    }
    if (!fence) { out.push(source[index]); continue; }
    const quoted = place.includes('>');
    const end = new RegExp(`^${quoted ? '[\\s>]' : '\\s'}*${fence}${fence[0]}*\\s*$`);
    const block = [source[index]];
    // What began in a quote ends with it.
    while (index + 1 < source.length && (!quoted || /^\s*>/.test(source[index + 1]))) {
      block.push(source[index += 1]);
      if (end.test(source[index])) break;
    }
    if (block.length < 2 || !end.test(block.at(-1))) block.push(place.replace(/[^\s>]/g, ' ') + fence);
    out.push(keep(block.join('\n'), 'F'));
  }
  let text = out.join('\n')
    .replace(CODE, code => keep(code))
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+|[^@>\s]+@[^@>\s]+\.\w+)>/g, '$1')
    .replace(/^(.*?)<br\s*\/?>/gim, (_, before) => before + (before.includes('|') ? ' ' : '\n'))
    .replace(MONEY, found => (found === '$' ? '\\$' : found.length > 2 ? keep(found) : found));
  text = escapeTags(text);
  const placed = new Set();
  const calls = ({ name, called = name }) => called.replace(/^@+/, '');
  for (const person of [...people].sort((a, b) => calls(b).length - calls(a).length)) {
    const pattern = new RegExp(`@+${escaped(escapeTags(calls(person))).replace(/[\s_]+/g, '[\\s_]+')}(?![\\p{L}\\p{N}])`, 'giu');
    text = text.replace(pattern, () => { placed.add(person); return keep(tagOf(person.name)); });
  }
  const front = people.filter(person => !placed.has(person)).map(({ name }) => keep(tagOf(name)));
  if (front.length) text = `${front.join(' ')}${START.test(text) ? '\n\n' : ' '}${text.trimStart()}`;
  const restore = part => part.replace(/\u0000F?(\d+)\u0000/g, (_, index) => restore(kept[index]));
  return restore(keepLines(makeRoom(text))).trim();
}
export const mentionOf = ({ id, name }) => ({ type: 'mention', text: tagOf(name), mentioned: { id, name } });

// [choices: question | option | option] as the last line of a message.
export function readChoices(text) {
  const match = /(?:^|\n)[ \t]*\[choices:([^\n]+)\]\s*$/i.exec(tidy(text));
  if (!match) return null;
  const [question, ...options] = match[1].split('|').map(part => part.trim());
  return { question, options: [...new Set(options.filter(Boolean))], above: tidy(text).slice(0, match.index).trim() };
}
export const choiceCard = ({ question, options }) => ({
  contentType: 'application/vnd.microsoft.card.adaptive',
  content: {
    type: 'AdaptiveCard', version: '1.5', msteams: { width: 'Full' },
    body: [{ type: 'TextBlock', text: question, wrap: true, weight: 'Bolder' }],
    // Teams shows the choice as a message of whoever made it.
    actions: options.map(choice => ({ type: 'Action.Submit', title: choice, data: { choice, msteams: { type: 'messageBack', text: choice, displayText: choice, value: { choice } } } })),
  },
});

// Names of the emoji Teams reacts with. It has many more.
export const REACTIONS = {
  OK: 'ok', THUMBSUP: 'like', DONE: '2705_whiteheavycheckmark', THANKS: 'praying', OnIt: '1f440_eyes', LGTM: 'like', SMILE: 'smile', HEART: 'heart',
  CLAP: 'clappinghands', MUSCLE: 'muscle', FIRE: 'fire', PARTY: '1f389_partypopper', JIAYI: '2795_heavyplussign', SOB: 'loudlycrying', THINKING: 'think',
  LAUGH: 'laugh', WOW: 'surprised', SAD: 'cry', CRY: 'cry', ANGRY: 'angry', NO: '274c_crossmark', EYES: '1f440_eyes',
};
const SHOWN = {
  like: '👍', heart: '❤️', laugh: '😆', surprised: '😮', sad: '😢', angry: '😠', ok: '👌', praying: '🙏', smile: '🙂', clappinghands: '👏', muscle: '💪',
  fire: '🔥', loudlycrying: '😭', cry: '😢', think: '🤔', yes: '👍', plusone: '👍', launch: '🚀', cwl: '😂', rofl: '🤣',
};
export function showReaction(type) {
  const name = String(type).replace(/-tone\d$/, '');
  const code = /^([0-9a-f]{4,5})_/.exec(name)?.[1];
  return SHOWN[name.toLowerCase()] ?? (code ? String.fromCodePoint(parseInt(code, 16)) : name);
}

// The width and height of a png, gif or jpeg, or null when it is none.
export function pictureSize(bytes) {
  if (bytes.length > 24 && bytes.readUInt32BE(0) === 0x89504e47) return { type: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.length > 10 && bytes.toString('latin1', 0, 4) === 'GIF8') return { type: 'image/gif', width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  if (bytes.length > 4 && bytes.readUInt16BE(0) === 0xffd8) {
    for (let at = 2; at + 9 < bytes.length && bytes[at] === 0xff; at += 2 + bytes.readUInt16BE(at + 2)) {
      const marker = bytes[at + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { type: 'image/jpeg', width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    }
  }
  return null;
}
