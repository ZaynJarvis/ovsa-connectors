// SPDX-License-Identifier: AGPL-3.0
// From the agent's Markdown to Telegram's HTML. A regular message has bold, links,
// code and quotes. Headings, tables, formulas and long texts take a rich one.

const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const SIGNS = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const tidy = text => String(text).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008]/g, '').replace(/\t/g, '    ');

// ```sh ~/.profile opens a block, ```npm i``` is code on one line.
const FENCE = /^(\s*)(`{3,}(?=[^`]*$)|~{3,}(?!.*~~))\s*([\w+#.-]*)/;
const closes = (fence, line) => new RegExp(`^\\s*${fence}${fence[0]}*\\s*$`).test(line);
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(?:\s+(.*))?$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const DIVIDER = /^(?=.*\|)\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/;
const FORMULA = /^\s*(\$\$|\\\[)/;

const indentOf = line => /^ */.exec(line)[0].length;

// A formula that has its lines to itself, from $$ to $$ or from \[ to \].
function formulaAt(lines, at) {
  const sign = FORMULA.exec(lines[at])?.[1];
  if (!sign) return null;
  const last = sign === '$$' ? sign : '\\]';
  const text = lines.slice(at).join('\n').trimStart().slice(2);
  const length = text.indexOf(last);
  if (length < 1 || /\n\s*\n/.test(text.slice(0, length)) || !/^[ \t.,]*(?:\n|$)/.test(text.slice(length + 2))) return null;
  return { text: text.slice(0, length).trim(), end: at + text.slice(0, length).split('\n').length - 1 };
}

// The cells of a row. Where there are more of them than columns, a "|" in code or in
// a formula was none.
const between = line => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/);
function cellsIn(line, columns) {
  const cells = between(line);
  return cells.length > columns ? between(line.replace(WHOLE, part => part.replace(/(?<!\\)\|/g, '\\|'))) : cells;
}
// As many cells as there are columns. What is left over goes into the last one.
function rowOf(line, columns) {
  const cells = cellsIn(line, columns);
  return Array.from({ length: columns }, (_, at) => cells.slice(at, at + 1 < columns ? at + 1 : undefined).join('|').trim().replaceAll('\\|', '|'));
}
// How many columns the table has that begins here, or 0.
function tableAt(lines, at) {
  if (!lines[at].includes('|') || !DIVIDER.test((lines[at + 1] ?? '').trim())) return 0;
  const columns = between(lines[at + 1]).length;
  return cellsIn(lines[at], columns).length === columns ? columns : 0;
}

// The blocks a text is made of. `gap` tells that an empty line stood before one.
// Telegram takes 16 levels: seven lists with their items, and the marks in them.
export function parse(source, room = 7) {
  const lines = Array.isArray(source) ? source : tidy(source).split('\n');
  const blocks = [];
  let gap = false;
  let open = null;
  const add = block => { blocks.push({ ...block, gap }); gap = false; open = null; return blocks.at(-1); };
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at];
    if (!line.trim()) { gap = blocks.length > 0; open = null; continue; }
    let match;
    if ((match = FENCE.exec(line))) {
      const [, indent, fence, language] = match;
      const body = [];
      while ((at += 1) < lines.length && !closes(fence, lines[at])) body.push(lines[at].slice(Math.min(indentOf(lines[at]), indent.length)));
      add(language === 'math' ? { type: 'math', text: body.join('\n') } : { type: 'code', language, text: body.join('\n') });
    } else if ((match = formulaAt(lines, at))) {
      at = match.end;
      add({ type: 'math', text: match.text });
    } else if ((match = HEADING.exec(line))) add({ type: 'heading', level: match[1].length, text: match[2] });
    else if (RULE.test(line)) add({ type: 'rule' });
    else if (room && QUOTE.test(line)) {
      const body = [];
      for (; at < lines.length && (match = QUOTE.exec(lines[at])); at += 1) body.push(match[1]);
      at -= 1;
      add({ type: 'quote', blocks: parse(body, room - 1) });
    } else if (!ITEM.test(line) && (match = tableAt(lines, at))) {
      const align = rowOf(lines[at += 1], match).map(cell => (/^:-+:$/.test(cell) ? 'center' : /-:$/.test(cell) ? 'right' : 'left'));
      const rows = [rowOf(line, match)];
      while (lines[at + 1]?.includes('|') && !ITEM.test(lines[at + 1])) rows.push(rowOf(lines[at += 1], match));
      add({ type: 'table', align, rows });
    } else if (room && (match = ITEM.exec(line)) && (match[3] !== undefined || !open)) {
      const [, indent, sign, first = ''] = match;
      const body = [first];
      // What is set in further than its sign belongs to an item.
      for (let next = at + 1; next < lines.length; next += 1) {
        if (lines[next].trim() ? indentOf(lines[next]) <= indent.length : !lines.slice(next).find(one => one.trim())?.startsWith(' '.repeat(indent.length + 1))) break;
        body.push(lines[next].slice(Math.min(indentOf(lines[next]), indent.length + sign.length + 1)));
        at = next;
      }
      const ordered = /\d/.test(sign);
      const box = /^\[([ xX])\]\s+/.exec(first);
      if (box) body[0] = first.slice(box[0].length);
      const item = { checked: box ? box[1] !== ' ' : null, blocks: parse(body, room - 1) };
      const last = blocks.at(-1);
      if (last?.type === 'list' && last.ordered === ordered) { last.items.push(item); gap = false; } else add({ type: 'list', ordered, start: ordered ? parseInt(sign, 10) : 1, items: [item] });
      open = null;
    } else if (open) open.text += `\n${line.trim().replace(/\\$/, '')}`;
    else open = add({ type: 'text', text: line.trim().replace(/\\$/, '') });
  }
  return blocks;
}

const CODE = /(`+)(?!`)([\s\S]+?)(?<!`)\1(?!`)/g;
// $x^2$ and \(x^2\) are formulas. $5 is not, and \(so\) are brackets.
const MATH = /\\\((?=\s*\w\s*\\\)|[^\n\^_=+<>\\]*(?!\\\))[\^_=+<>\\])(.{1,999}?)\\\)|\$\$(.+?)\$\$|(?<![\\$\w])\$(?![\s\d$])((?:\\.|[^$\n\\])+?)(?<!\s)\$(?![\w$])/g;
const WHOLE = new RegExp(`${CODE.source}|${MATH.source}`, 'g');
const LINK = /!?\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\(\s*<?([^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
// Telegram drops a link to anything else without a word: to localhost, to a file, or
// to an address with something left to fill in.
const ADDRESS = /^(?:tg:(?:\/\/)?[\w-]+|https?:\/\/(?:[\w.:~+-]+@)?(?:\[[\da-f:.]+\]|[\p{L}\p{M}\p{N}_-]*\.[\p{L}\p{M}\p{N}._-]*)(?::\d+)?)(?:[/?#]|$)/iu;
const linked = (url, rich) => (ADDRESS.test(url) && URL.canParse(url)) || (rich && /^(?:mailto|tel):/i.test(url));
const EMPHASIS = [
  [/\*\*\*(?=\S)([^\n]*?\S)\*\*\*/g, '<b><i>$1</i></b>'],
  [/\*\*(?=\S)([^\n]*?\S)\*\*/g, '<b>$1</b>'],
  [/(?<![\p{L}\p{N}_])__(?=\S)([^\n]*?\S)__(?![\p{L}\p{N}_])/gu, '<b>$1</b>'],
  [/~~(?=\S)([^\n]*?\S)~~/g, '<s>$1</s>'],
  [/(?<![a-z0-9*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![a-z0-9*])/gi, '<i>$1</i>'],
  [/(?<![\p{L}\p{N}_])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\p{L}\p{N}_])/gu, '<i>$1</i>'],
];
function nested(html) {
  const open = [];
  for (const [, end, tag] of html.matchAll(/<(\/?)([bis])>/g)) if (!end) open.push(tag); else if (open.pop() !== tag) return false;
  return !open.length;
}

const pattern = name => new RegExp(`@+${escape(name.replace(/^@+/, '')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[\s_]+/g, '[\\s_]+')}(?![\\p{L}\\p{N}])`, 'giu');
// Somebody with a username is mentioned by it, as people do it here.
const tagOf = ({ id, name, username }) => (username ? `@${username}` : `<a href="tg://user?id=${id}">${escape(name)}</a>`);

// The words of one block, with the people named in them.
function words(text, { people = [], placed = new Set(), rich = false, bare = false }) {
  const kept = [];
  const keep = html => `\u0000${kept.push(html) - 1}\u0000`;
  const restore = part => part.replace(/\u0000(\d+)\u0000/g, (_, index) => restore(kept[index]));
  const show = (part, some = people) => {
    const marked = part
      .replace(CODE, (_, __, code) => keep(`<code>${escape(code.replace(/^ (.*[^ ].*) $/, '$1'))}</code>`))
      .replace(MATH, (_, ...found) => { const formula = escape(found.slice(0, 3).find(one => one !== undefined).trim()); return keep(rich ? `<tg-math>${formula}</tg-math>` : `<code>${formula}</code>`); })
      .replace(/\\([!-/:-@[-`{-~])/g, (_, sign) => keep(escape(sign)))
      .replace(LINK, (_, label, url) => {
        const link = !bare && linked(url, rich);
        // Nobody is mentioned by the words of a link.
        const said = restore(show(label.trim(), link ? [] : some));
        // In a regular message a link that is code, too, is only code.
        if (link) return keep(`<a href="${escape(url)}">${(rich ? said : said.replace(/<\/?code>/g, '')) || escape(url)}</a>`);
        const address = url.replace(/^(?:mailto|tel):/i, '');
        return keep(visible(said).includes(address) ? said : said ? `${said} (${escape(address)})` : escape(address));
      })
      .replace(/<((?:https?:\/\/|mailto:)[^>\s]+|[^@>\s]+@[^@>\s]+\.\w+)>/g, (_, url) => keep(escape(url.replace(/^mailto:/, ''))))
      .replace(/https?:\/\/[^\s<>*\u0000\u3000-\u303f\uff00-\uffef]+/g, url => keep(escape(url)))
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name) => SIGNS[name]);
    let plain = escape(marked);
    for (const person of some) plain = plain.replace(pattern(person.called), () => { placed.add(person); return keep(tagOf(person)); });
    const styled = EMPHASIS.reduce((html, [find, tags]) => html.replace(find, tags), plain);
    return nested(styled) ? styled : plain;
  };
  return restore(show(text));
}

const wide = char => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}/u.test(char);
const widthOf = text => [...text].reduce((sum, char) => sum + (wide(char) ? 2 : 1), 0);
// A table as text, for where there are no tables. A wide one has no columns.
function drawTable({ rows, align }) {
  const plain = rows.map(cells => cells.map(cell => visible(words(cell, { bare: true })).replace(/\s*\n\s*/g, ' ')));
  const widths = align.map((_, column) => Math.max(...plain.map(cells => widthOf(cells[column])), 3));
  if (widths.reduce((sum, width) => sum + width, 0) > 100) return plain.map(cells => cells.join(' | ')).join('\n');
  const draw = cells => cells.map((cell, column) => {
    const room = ' '.repeat(widths[column] - widthOf(cell));
    return align[column] === 'right' ? room + cell : cell + room;
  }).join(' | ').trimEnd();
  return [draw(plain[0]), widths.map(width => '-'.repeat(width)).join('-+-'), ...plain.slice(1).map(draw)].join('\n');
}
// What stays of some HTML once Telegram has read it.
export const visible = html => html.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot);/g, (_, name) => SIGNS[name]);

const pre = (text, language) => (language ? `<pre><code class="language-${escape(language)}">${escape(text)}</code></pre>` : `<pre>${escape(text)}</pre>`);
const signOf = ({ ordered, start }, index, { checked }) => (checked === null ? (ordered ? `${start + index}.` : '•') : checked ? '☑' : '☐');

function regular(blocks, context, quoted = false) {
  return blocks.map(block => {
    const before = block.gap ? '\n\n' : '\n';
    switch (block.type) {
      case 'code': return before + pre(block.text, block.language);
      case 'math': return before + pre(block.text);
      case 'table': return before + pre(drawTable(block));
      case 'heading': return `${before}<b>${words(block.text, context).replace(/<\/?b>/g, '')}</b>`;
      case 'rule': return `${before}———`;
      // Telegram has no quotes inside quotes.
      case 'quote': return before + (quoted ? regular(block.blocks, context, true) : `<blockquote>${regular(block.blocks, context, true)}</blockquote>`);
      case 'list': return before + block.items.map((item, index) => {
        const sign = signOf(block, index, item);
        return `${sign} ${regular(item.blocks.map(one => ({ ...one, gap: false })), context, quoted).replace(/\n(?!<(?:pre|blockquote)|[^<]*<\/(?:pre|code)>)/g, `\n${' '.repeat(sign.length + 2)}`)}`;
      }).join('\n');
      default: return before + words(block.text, context);
    }
  }).join('').replace(/^\n+/, '');
}

function rich(blocks, context) {
  const inner = text => words(text, { ...context, rich: true }).replace(/\n/g, '<br>');
  return blocks.map(block => {
    switch (block.type) {
      case 'code': return pre(block.text, block.language);
      case 'math': return `<tg-math-block>${escape(block.text)}</tg-math-block>`;
      case 'table': {
        const row = (cells, tag) => `<tr>${cells.map((cell, column) => `<${tag} align="${block.align[column]}">${inner(cell).replaceAll('<br>', ' ')}</${tag}>`).join('')}</tr>`;
        return `<table bordered striped>${block.rows.map((cells, index) => row(cells, index ? 'td' : 'th')).join('')}</table>`;
      }
      case 'heading': return `<h${block.level}>${inner(block.text)}</h${block.level}>`;
      case 'rule': return '<hr/>';
      case 'quote': return `<blockquote>${rich(block.blocks, context)}</blockquote>`;
      case 'list': {
        const items = block.items.map(({ checked, blocks: [first, ...others] }) => {
          const box = checked === null ? '' : `<input type="checkbox"${checked ? ' checked' : ''}>`;
          return `<li>${box}${first?.type === 'text' ? inner(first.text) : first ? rich([first], context) : ''}${rich(others, context)}</li>`;
        }).join('');
        return block.ordered ? `<ol${block.start === 1 ? '' : ` start="${block.start}"`}>${items}</ol>` : `<ul>${items}</ul>`;
      }
      default: return `<p>${inner(block.text)}</p>`;
    }
  }).join('');
}

// Of a regular message Telegram formats the first hundred places.
const fits = html => visible(html).length <= 4096 && html.split(/<[a-z]/).length <= 100;
const structured = blocks => blocks.some(block => ['heading', 'table', 'math'].includes(block.type)
  || (block.type === 'text' && new RegExp(MATH.source).test(block.text.replace(/`[^`]*`/g, '')))
  || (block.type === 'quote' && structured(block.blocks))
  || (block.type === 'list' && block.items.some(item => item.checked !== null || structured(item.blocks))));

// A text in parts, cut between lines, or else between words. What goes on in the
// next part begins there as it did: code with its fence, a table with its head.
function split(markdown, limit) {
  const parts = [''];
  let fence = null;
  let head = null;
  const pieces = new RegExp(`.{1,${limit}}(?:(?<=[\\s，。；！？])|$)|.{1,${limit}}`, 'gu');
  const lines = tidy(markdown).split('\n').flatMap(one => one.match(pieces) ?? ['']);
  for (const [at, line] of lines.entries()) {
    if (!line.includes('|') || ITEM.test(line)) head = null;
    const starts = !fence && !head && tableAt(lines, at);
    // Code may begin behind the sign of a list or of a quote.
    const [signs] = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+|>\s*)*/.exec(line);
    const opens = !fence && FENCE.exec(line.slice(signs.length));
    const ends = fence && closes(fence.sign, fence.end.includes('>') ? line.replace(/^[\s>]*/, '') : line);
    // The first line of code or of a table stays with the next, and the last one with its code.
    const more = starts || opens ? (lines[at + 1] ?? '').length + 1 : 0;
    if (!ends && parts.at(-1).length + line.length + more > limit) {
      if (fence) parts[parts.length - 1] += `${fence.end}\n`;
      parts.push(fence ? `${fence.line}\n` : head && at > head.end ? head.text : '');
    }
    if (starts) head = { text: `${line}\n${lines[at + 1]}\n`, end: at + 1 };
    if (ends) fence = null;
    else if (opens) {
      const before = signs.replace(/[^\s>]/g, ' ');
      fence = { sign: opens[2], line: before + opens.input, end: before + opens[2] };
    }
    parts[parts.length - 1] += `${line}\n`;
  }
  return parts.filter(part => part.trim());
}

// The ways to send a text: as one rich message if it needs to be one, and as
// regular messages. Each of the people is mentioned where the text has @name, or
// else in front.
export function toTelegram(markdown, people = []) {
  const draw = (source, how) => {
    const placed = new Set();
    const html = how(parse(source), { people, placed });
    return { html, missing: people.filter(person => !placed.has(person)) };
  };
  const front = missing => missing.map(tagOf).join(' ');
  const whole = draw(markdown, regular);
  const named = front(whole.missing);
  const single = [named, whole.html].filter(Boolean).join(/^<(?:pre|blockquote)/.test(whole.html) ? '\n' : ' ');
  const grand = structured(parse(markdown)) || !fits(single) ? draw(markdown, rich) : null;
  const cut = (text, limit) => split(text, limit).flatMap(part => { const { html } = draw(part, regular); return fits(html) || limit < 100 ? [html] : cut(part, limit >> 1); });
  const parts = fits(single) ? [single] : [named, ...cut(markdown, 3500)];
  return { rich: grand && `${grand.missing.length ? `<p>${front(grand.missing)}</p>` : ''}${grand.html}`, parts: parts.filter(part => visible(part).trim()) };
}

// [choices: question | option | option] as the last line of a message.
export function readChoices(text) {
  const match = /(?:^|\n) *\[choices:([^\n]+)\]\s*$/i.exec(tidy(text));
  if (!match) return null;
  const [question, ...options] = match[1].split('|').map(part => part.trim());
  return { question, options: [...new Set(options.filter(Boolean))], above: tidy(text).slice(0, match.index).trim() };
}
// Short options stand next to each other. Nobody sees who pressed what, so the
// buttons tell: the choice of the one person in a private chat, or how many.
export function keyboard(options, votes = {}, alone = true) {
  const counts = Object.values(votes);
  const buttons = options.map((option, index) => {
    const count = counts.filter(one => one === option).length;
    return { text: !count ? option : alone ? `✓ ${option}` : `${option} · ${count}`, callback_data: `c${index}` };
  });
  const row = options.length <= 3 && options.every(option => widthOf(option) <= 12);
  return { inline_keyboard: row ? [buttons] : buttons.map(button => [button]) };
}
// [topic: name] as the first line of a message.
export function readTopic(text) {
  const match = /^\s*\[topic:([^\]\n]+)\] *(?:\n|$)/i.exec(tidy(text));
  const name = [...match?.[1].trim() ?? ''].slice(0, 128).join('');
  return name ? { name, rest: tidy(text).slice(match[0].length) } : null;
}

// Telegram has a fixed set of reactions.
export const REACTIONS = {
  OK: '👌', THUMBSUP: '👍', DONE: '💯', THANKS: '🙏', OnIt: '👀', LGTM: '👍', SMILE: '😁', HEART: '❤', CLAP: '👏', MUSCLE: '⚡', FIRE: '🔥', PARTY: '🎉',
  JIAYI: '👍', SOB: '😭', THINKING: '🤔', LAUGH: '🤣', WOW: '🤯', SAD: '😢', ANGRY: '😡', NO: '👎', EYES: '👀', LOVE: '🥰', COOL: '😎', SALUTE: '🫡',
  HANDSHAKE: '🤝', TROPHY: '🏆', SHRUG: '🤷', WRITING: '✍', BROKENHEART: '💔',
};
export const reactionOf = type => Object.keys(REACTIONS).find(name => name.toLowerCase() === String(type).toLowerCase()) ?? null;
