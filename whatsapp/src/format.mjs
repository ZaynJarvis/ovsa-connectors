// SPDX-License-Identifier: AGPL-3.0
// Markdown as WhatsApp shows it: *bold*, _italic_, ~struck~, `code`, ``` blocks,
// > quotes and lists. It has no headings, tables or named links.

const MARKS = { '\u0001': '*', '\u0002': '*', '\u0003': '_', '\u0004': '_', '\u0005': '~', '\u0006': '~' };

const CODE = /(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;
// `whole` is for what is bold as a whole, and has no bold in it.
function inline(text, keep, whole = false) {
  const bold = whole ? '$1' : '\u0001$1\u0002';
  const result = text
    .replace(CODE, (_, ticks, code) => keep(`\`${code.trim()}\``))
    .replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, (_, character) => keep(character))
    .replace(/!?\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g,
      (_, label, url) => (!label.trim() || label.trim() === url ? keep(url) : `${label} (${keep(url)})`))
    .replace(/<?(https?:\/\/[^\s<>\u0000]+)>?/g, (_, url) => keep(url))
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*(?!\*)/g, bold)
    .replace(/(?<![\w_])__(?=\S)(.+?)(?<=\S)__(?![\w_])/g, bold)
    .replace(/(?<![\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/g, '\u0003$1\u0004')
    .replace(/(?<![\w_])_(?=[^\s_])([^\n]*?[^\s_])_(?![\w_])/g, '\u0003$1\u0004')
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '\u0005$1\u0006');
  // WhatsApp wants room around a mark, which Chinese and the like leave out.
  return (whole ? `\u0001${result.trim()}\u0002` : result)
    .replace(/([\p{L}\p{N}])([\u0001\u0003\u0005])/gu, '$1 $2').replace(/([\u0002\u0004\u0006])([\p{L}\p{N}])/gu, '$1 $2')
    .replace(/[\u0001-\u0006]/g, mark => MARKS[mark]);
}

// A "|" in code ends no cell.
const cells = line => line.trim().replace(CODE, code => code.replace(/(?<!\\)\|/g, '\\|')).replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'));
const DIVIDER = /^(?=.*\|)\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/;
// Code and tables may begin behind the sign of a list or of a quote.
const PLACE = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+|>\s*)*/;
const below = line => (line ?? '').replace(/^[\s>]*/, '').trimEnd();
const isRow = line => line?.includes('|') && !/^(?:[-*+]|\d{1,9}[.)])\s/.test(below(line));
// ```sh ~/.profile opens a block of code, ```npm i``` is code on one line.
const FENCE = /^(?:`{3,}(?=[^`]*$)|~{3,}(?!.*~~))/;

export function toWhatsApp(markdown) {
  const kept = [];
  const keep = value => `\u0000${kept.push(value) - 1}\u0000`;
  const lines = String(markdown).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008]/g, '').split('\n');
  const out = [];
  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index];
    const [place] = PLACE.exec(text);
    const inner = text.slice(place.length);
    const sign = place.replace(/>\s*/g, '').replace(/[*+]/g, '-').trimEnd();
    const fence = FENCE.exec(inner)?.[0];
    if (fence) {
      const quoted = place.includes('>');
      const [before, end] = ['', `${fence}${fence[0]}*\\s*$`].map(more => new RegExp(`^${quoted ? '[\\s>]' : '\\s'}*${more}`));
      const code = [];
      // What began in a quote ends with it.
      while (index + 1 < lines.length && (!quoted || /^\s*>/.test(lines[index + 1])) && !end.test(lines[index += 1])) code.push(lines[index]);
      // Set in as far as the block is, or all of its lines are.
      const room = line => before.exec(line)[0].length;
      const indent = code.filter(below).reduce((least, line) => Math.min(least, room(line)), place.length);
      for (const [at, line] of code.entries()) code[at] = line.slice(Math.min(indent, room(line)));
      out.push(`${sign}${sign && (code.length > 1 ? '\n' : ' ')}${keep(`\`\`\`${code.join('\n')}\`\`\``)}`);
    } else if (inner.includes('|') && DIVIDER.test(below(lines[index + 1]))) {
      const quote = place.includes('>') ? '> ' : '';
      const head = cells(inner).filter(Boolean).join(' | ');
      if (head) out.push(`${quote}${sign}${sign && ' '}${inline(head, keep, true)}`);
      for (index += 2; isRow(lines[index]); index += 1) out.push(quote + inline(cells(below(lines[index])).join(' | '), keep));
      index -= 1;
    } else if (/^\s{0,3}#{1,6}\s+\S/.test(text)) {
      out.push(inline(text.replace(/^\s*#+\s+/, '').replace(/\s+#+\s*$/, ''), keep, true));
    } else if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(text)) {
      out.push('');
    } else {
      out.push(inline(text
        .replace(/^(\s*)[*+-]\s+\[( |x|X)\]\s+/, (_, space, mark) => `${space}- ${mark === ' ' ? '☐' : '☑'} `)
        .replace(/^(\s*)[*+]\s+/, '$1- '), keep));
    }
  }
  const restore = text => text.replace(/\u0000(\d+)\u0000/g, (_, index) => restore(kept[index]));
  return restore(out.join('\n').replace(/\n{3,}/g, '\n\n')).trim();
}

const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Puts each person's @number where the text has their @name, or in front.
export function placeMentions(text, people) {
  let result = text;
  const front = [];
  for (const { name, user } of [...people].sort((a, b) => b.name.length - a.name.length)) {
    const pattern = new RegExp(`@+${escaped(name.replace(/^@+/, '')).replace(/[\s_]+/g, '[\\s_]+')}(?![\\p{L}\\p{N}])`, 'giu');
    const placed = result.replace(pattern, `@${user}`);
    if (placed === result && !result.includes(`@${user}`)) front.push(`@${user}`);
    result = placed;
  }
  return [...front, result].join(' ').trim();
}

// [group: Name | member, member], [add: member, member] or
// [poll: question | option | option] as the first line of a message.
export function directive(text) {
  const match = /^\s*\[(group|add|poll):([^\n]+)\][ \t]*(?:\n|$)/i.exec(text);
  if (!match) return null;
  const [head, ...parts] = match[2].split('|').map(part => part.trim());
  const people = list => (list ?? '').split(/[,，、;；]/).map(name => name.trim()).filter(Boolean);
  const kind = match[1].toLowerCase();
  const rest = text.slice(match[0].length).trim();
  if (kind === 'group') return { kind, name: head, people: people(parts.join(',')), rest };
  if (kind === 'add') return { kind, people: people(match[2].replaceAll('|', ',')), rest };
  return { kind, question: head, options: parts.filter(Boolean), rest };
}
