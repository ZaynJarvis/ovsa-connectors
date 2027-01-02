// SPDX-License-Identifier: AGPL-3.0
// What a Teams message says, as Markdown. Teams writes its messages as HTML.

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = text => text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,6}));/gi, (all, hex, number, name) => {
  if (name) return NAMED[name.toLowerCase()] ?? all;
  const code = hex ? parseInt(hex, 16) : Number(number);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
});

const TAG = /<!--[\s\S]*?-->|<(\/?)([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
const SINGLE = new Set(['br', 'hr', 'img', 'input', 'wbr', 'col']);
const attributes = text => Object.fromEntries([...text.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)]
  .map(([, name, double, single, bare]) => [name.toLowerCase(), decode(double ?? single ?? bare)]));

function parse(html) {
  const top = { tag: '', attrs: {}, inner: [] };
  const open = [top];
  let at = 0;
  const text = end => { if (end > at) open.at(-1).inner.push(decode(html.slice(at, end))); };
  for (const match of html.matchAll(TAG)) {
    text(match.index);
    at = match.index + match[0].length;
    const tag = match[2]?.toLowerCase();
    if (!tag) continue;
    if (match[1]) {
      const from = open.findLastIndex(node => node.tag === tag);
      if (from > 0) open.length = from;
      continue;
    }
    const node = { tag, attrs: attributes(match[3]), inner: [] };
    open.at(-1).inner.push(node);
    if (!SINGLE.has(tag) && !match[3].endsWith('/') && open.length < 100) open.push(node);
  }
  text(html.length);
  return top;
}

// The edge of a block: any number of them next to each other make one line break.
const EDGE = '\u0001';
const lines = text => text.replace(new RegExp(`^[\\s${EDGE}]+|[\\s${EDGE}]+$`, 'g'), '').split(new RegExp(`${EDGE}+|\\n`)).map(line => line.trimEnd());
const mark = (sign, text) => {
  const [, before, body, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  return body && !/[\n\u0001]/.test(body) ? `${before}${sign}${body}${sign}${after}` : text;
};
const all = (node, tag) => node.inner.flatMap(child => (typeof child === 'string' ? [] : child.tag === tag ? [child] : child.tag === 'table' ? [] : all(child, tag)));
const raw = node => (typeof node === 'string' ? node : node.tag === 'br' ? '\n'
  : node.inner.map(raw).join('') + (['div', 'p'].includes(node.tag) ? '\n' : ''));
const kindOf = node => /schema\.skype\.com\/(\w+)/.exec(node.attrs.itemtype ?? '')?.[1] ?? null;

// Reads the HTML of a message. Besides the text it finds the pictures, the
// places of attachments, and the message quoted.
export function readHtml(html) {
  const found = { images: [], attachments: [], quote: null };
  const kept = [];
  const keep = text => `\u0000${kept.push(text) - 1}\u0000`;
  const inner = node => node.inner.map(show).join('');
  function show(node) {
    if (typeof node === 'string') return node.replace(/[\u0000\u0001]/g, '').replace(/\s+/g, ' ');
    const { tag, attrs } = node;
    const kind = kindOf(node);
    if (kind === 'Mention') return `@${inner(node).trim()}`;
    if (kind === 'Emoji') return attrs.alt ?? inner(node);
    if (kind === 'Reply') {
      const preview = all(node, 'p').find(one => one.attrs.itemprop === 'preview');
      const sender = all(node, 'strong').find(one => one.attrs.itemprop === 'mri');
      found.quote = { id: attrs.itemid ?? '', sender: { id: sender?.attrs.itemid ?? null, name: sender ? raw(sender).trim() : null }, text: preview ? lines(inner(preview)).join(' ') : '' };
      return '';
    }
    switch (tag) {
      case 'br': return '\n';
      case 'hr': return `${EDGE}---${EDGE}`;
      case 'at': return `@${inner(node).trim()}`;
      case 'emoji': return attrs.alt ?? '';
      case 'img': if (attrs.src) found.images.push({ url: attrs.src, name: attrs.alt ?? '' }); return '';
      case 'attachment': if (attrs.id) found.attachments.push(attrs.id); return '';
      case 'quoted': case 'systemeventmessage': case 'style': case 'script': return '';
      case 'b': case 'strong': return mark('**', inner(node));
      case 'i': case 'em': return mark('*', inner(node));
      case 's': case 'strike': case 'del': return mark('~~', inner(node));
      case 'code': return keep(`\`${raw(node).replace(/\u00a0/g, ' ')}\``);
      case 'pre': case 'codeblock': {
        const language = /language-(\w+)/.exec(`${attrs.class ?? ''} ${all(node, 'code')[0]?.attrs.class ?? ''}`)?.[1] ?? '';
        return EDGE + keep(`\`\`\`${language.toLowerCase()}\n${raw(node).replace(/\u00a0/g, ' ').replace(/\n+$/, '')}\n\`\`\``) + EDGE;
      }
      case 'a': {
        const text = inner(node).trim();
        const url = attrs.href ?? '';
        if (!/^(https?|mailto|tel):/i.test(url)) return text;
        return !text || text === url || `mailto:${text}` === url || `${text}/` === url ? keep(text || url) : `[${text}](${keep(url)})`;
      }
      case 'ul': case 'ol': {
        let number = Number(attrs.start) || 1;
        return EDGE + node.inner.filter(child => child.tag).flatMap(child => {
          if (child.tag !== 'li') return lines(show(child)).map(line => `  ${line}`);
          const sign = tag === 'ol' ? `${number++}. ` : '- ';
          return lines(inner(child)).map((line, index) => (index ? ' '.repeat(sign.length) : sign) + line);
        }).join('\n') + EDGE;
      }
      case 'table': {
        const rows = all(node, 'tr').map(tr => tr.inner.filter(cell => ['td', 'th'].includes(cell.tag)).map(cell => lines(inner(cell)).join(' ').replaceAll('|', '\\|')));
        return EDGE + rows.flatMap((cells, index) => [`| ${cells.join(' | ')} |`, ...(index ? [] : [`|${' --- |'.repeat(cells.length)}`])]).join('\n') + EDGE;
      }
      case 'blockquote': return EDGE + lines(inner(node)).map(line => `> ${line}`).join('\n') + EDGE;
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return `${EDGE}${'#'.repeat(Number(tag[1]))} ${lines(inner(node)).join(' ')}${EDGE}`;
      case 'p': case 'div': return EDGE + inner(node) + EDGE;
      default: return inner(node);
    }
  }
  const text = lines(show(parse(html))).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { ...found, text: text.replace(/\u0000(\d+)\u0000/g, (_, index) => kept[index]) };
}

// The words on a card, whatever its kind, in the order they stand there.
export function readCard(content) {
  let card = content;
  if (typeof card === 'string') { try { card = JSON.parse(card); } catch { return ''; } }
  const words = [];
  const walk = (value, key) => {
    if (typeof value === 'string') { if (/^(title|subtitle|text|summary|value|activityTitle|activitySubtitle|activityText|fallbackText)$/.test(key) && value.trim()) words.push(value.trim()); }
    else if (Array.isArray(value)) value.forEach(one => walk(one, key));
    else if (value && typeof value === 'object') for (const [name, one] of Object.entries(value)) if (!['data', 'fallback', 'msteams'].includes(name)) walk(one, name);
  };
  walk(card, '');
  return [...new Set(words)].join('\n').slice(0, 4000);
}

export const MISSING = '[an attachment that Teams has not handed over]';
// Documents have a name that says what they are. Pictures do not.
export const withNames = (text, files) => [text, ...files.filter(file => file.type === 'file').map(file => `[file: ${file.name}]`)].filter(Boolean).join('\n');

const SIZES = ['B', 'KB', 'MB', 'GB'];
export function fileSize(bytes) {
  const step = Math.min(SIZES.length - 1, Math.floor(Math.log10(Math.max(1, bytes)) / 3));
  return `${Number((bytes / 1000 ** step).toFixed(1))} ${SIZES[step]}`;
}

const INFO = 'application/vnd.microsoft.teams.file.download.info';
const isCard = type => /^application\/vnd\.microsoft\.(card\.|teams\.card\.(o365connector|list))/.test(type);

// What a message brings along: documents, pictures, cards and forwarded messages.
function readAttachments(attachments) {
  const files = [];
  const lines = [];
  let quote = null;
  let marked = 0;
  for (const { contentType: type = '', contentUrl: url = null, content, name } of attachments) {
    if (type === INFO && content?.downloadUrl) files.push({ type: 'file', name: name || `file.${content.fileType ?? 'bin'}`, url: content.downloadUrl, tenant: content.tenantId ?? null, from: 'drive' });
    else if (type === 'reference' && url) files.push({ type: 'file', name: name || 'file', url, from: 'share' });
    else if (/^(image|audio|video)\//i.test(type) && url) files.push({ type: type.split('/')[0].toLowerCase(), name: name || nameOf(type), url, from: 'teams' });
    else if (isCard(type)) { marked += 1; lines.push(`[card: ${readCard(content)}]`); }
    else if (['messageReference', 'forwardedMessageReference'].includes(type)) {
      marked += 1;
      let about = content;
      try { about = typeof content === 'string' ? JSON.parse(content) : content; } catch { continue; }
      const person = about?.messageSender?.user ?? about?.originalMessageSender?.user ?? about?.messageSender?.application ?? {};
      const text = about?.messagePreview ?? (about?.originalMessageContent ? readHtml(about.originalMessageContent).text : '');
      if (type === 'messageReference') quote = { id: about?.messageId ?? '', sender: { id: person.id ?? null, name: person.displayName ?? null }, text };
      else lines.push(`[forwarded${person.displayName ? ` from ${person.displayName}` : ''}: ${text}]`);
    }
  }
  return { files, lines, quote, marked };
}
const nameOf = type => { const [kind, form] = type.toLowerCase().split(/[/;+]/); return `${kind}.${{ jpeg: 'jpg', '*': 'png', mpeg: 'mp3', quicktime: 'mov' }[form] ?? form}`; };

// One message, as the bot is given it or as Graph has it. `missing` tells that the
// text has places for attachments that did not come along.
export function readMessage({ html, plain, attachments = [], quoted = null }) {
  const body = html ? readHtml(html) : { text: decode(String(plain ?? '')
    .replace(/<at>([\s\S]*?)<\/at>/gi, '@$1').replace(/<quoted [^>]*\/?>|<attachment [^>]*>(<\/attachment>)?/gi, '')).trim(), images: [], attachments: [], quote: null };
  const { files, lines, quote, marked } = readAttachments(attachments);
  // Graph has the pictures in the text only. A GIF from the picker is nowhere else either.
  for (const { url, name } of body.images) {
    if (/\/hostedContents\//.test(url)) files.push({ type: 'image', name: /\.\w{3,4}$/.test(name) ? name : 'image.png', url, from: 'graph' });
    else if (!files.some(file => file.type === 'image')) lines.push(`[picture${name ? `: ${name}` : ''}]`);
  }
  const numbered = files.slice(0, 20).map((file, index) => ({ id: String(index + 1), ...file }));
  return {
    files: numbered, quote: quoted ?? body.quote ?? quote, missing: body.attachments.length > marked + files.filter(file => file.type === 'file').length + (quoted ? 1 : 0),
    text: withNames([body.text, ...lines].filter(Boolean).join('\n'), numbered),
    type: numbered.length ? numbered[0].type : 'text',
  };
}
