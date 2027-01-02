// SPDX-License-Identifier: AGPL-3.0
// From what Telegram delivers to Markdown: texts with their entities, and the
// blocks of rich messages.

const mark = (sign, text) => {
  const [, before, body, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  return body && !body.includes('\n') ? `${before}${sign}${body}${sign}${after}` : text;
};
const fenced = (text, language = '') => `\`\`\`${language}\n${text.replace(/\n+$/, '')}\n\`\`\``;
const quoted = text => text.split('\n').map(line => `> ${line}`).join('\n');
const link = (text, url) => (!text || text === url || `mailto:${text}` === url || `${url}/` === text || `${text}/` === url ? text || url : `[${text}](${url})`);
const nameOf = user => [user?.first_name, user?.last_name].filter(Boolean).join(' ');

function dress(entity, inner, raw) {
  switch (entity.type) {
    case 'bold': return mark('**', inner);
    case 'italic': return mark('*', inner);
    case 'strikethrough': return mark('~~', inner);
    case 'code': return `\`${raw}\``;
    case 'pre': return fenced(raw, entity.language);
    case 'blockquote': case 'expandable_blockquote': return quoted(inner);
    case 'text_link': return link(inner, entity.url);
    case 'text_mention': return `@${nameOf(entity.user) || raw}`;
    default: return inner;
  }
}
// Entities stand next to each other or within each other.
export function fromEntities(text, entities) {
  const walk = (from, to, list) => {
    let out = '';
    let at = from;
    for (let index = 0; index < list.length;) {
      const entity = list[index];
      const end = Math.min(entity.offset + entity.length, to);
      let next = index + 1;
      while (next < list.length && list[next].offset < end) next += 1;
      if (entity.offset >= at) {
        const block = ['pre', 'blockquote', 'expandable_blockquote'].includes(entity.type);
        const before = text.slice(at, entity.offset);
        out += before + (block && (out + before).trim() && !before.endsWith('\n') ? '\n' : '') + dress(entity, walk(entity.offset, end, list.slice(index + 1, next)), text.slice(entity.offset, end));
        at = end;
        if (block && at < to && text[at] !== '\n') out += '\n';
      }
      index = next;
    }
    return out + text.slice(at, to);
  };
  return walk(0, text.length, [...entities ?? []].sort((a, b) => a.offset - b.offset || b.length - a.length));
}

export function fromRichText(text) {
  if (text === undefined || text === null) return '';
  if (typeof text === 'string') return text;
  if (Array.isArray(text)) return text.map(fromRichText).join('');
  const inner = fromRichText(text.text);
  switch (text.type) {
    case 'bold': return mark('**', inner);
    case 'italic': return mark('*', inner);
    case 'strikethrough': return mark('~~', inner);
    case 'code': return `\`${inner}\``;
    case 'mathematical_expression': return `$${text.expression}$`;
    case 'custom_emoji': return text.alternative_text ?? '';
    case 'url': return link(inner, text.url);
    case 'text_mention': return `@${nameOf(text.user) || inner}`;
    case 'button': return `[button: ${fromRichText(text.button?.text)}]`;
    default: return inner;
  }
}

// The blocks as text. `media` is called with each block that holds a file.
export function fromBlocks(blocks, media = () => '') {
  const caption = ({ caption: about }) => (about ? fromRichText(about.text) : '');
  const inner = list => fromBlocks(list, media);
  const draw = block => {
    switch (block.type) {
      case 'heading': return `${'#'.repeat(block.size ?? 2)} ${fromRichText(block.text)}`;
      case 'pre': return fenced(fromRichText(block.text), block.language);
      case 'divider': return '---';
      case 'mathematical_expression': return `$$${block.expression}$$`;
      case 'anchor': case 'thinking': return '';
      case 'list': return block.items.map(item => {
        const sign = item.has_checkbox ? `- [${item.is_checked ? 'x' : ' '}]` : /^[\w]+[.)]$/.test(item.label ?? '') ? item.label : item.value ? `${item.value}.` : '-';
        return `${sign} ${inner(item.blocks ?? []).replace(/\n\n/g, '\n').replace(/\n/g, '\n  ')}`;
      }).join('\n');
      case 'blockquote': case 'expandable_blockquote': return quoted([inner(block.blocks), fromRichText(block.credit)].filter(Boolean).join('\n'));
      case 'pullquote': return quoted([fromRichText(block.text), fromRichText(block.credit)].filter(Boolean).join('\n'));
      case 'table': {
        const rows = block.cells.map(cells => `| ${cells.map(cell => fromRichText(cell.text).replace(/\s*\n\s*/g, ' ').replaceAll('|', '\\|')).join(' | ')} |`);
        rows.splice(1, 0, `|${' --- |'.repeat(block.cells[0]?.length ?? 1)}`);
        return [fromRichText(block.caption), ...rows].filter(Boolean).join('\n');
      }
      case 'details': return [mark('**', fromRichText(block.summary)), inner(block.blocks)].filter(Boolean).join('\n');
      case 'collage': case 'slideshow': return [inner(block.blocks), caption(block)].filter(Boolean).join('\n');
      case 'map': return [`[location: ${block.location?.latitude}, ${block.location?.longitude}]`, caption(block)].filter(Boolean).join(' ');
      case 'buttons': return block.buttons.map(button => `[button: ${fromRichText(button.text)}]`).join(' ');
      case 'animation': case 'audio': case 'document': case 'photo': case 'video': case 'voice_note': return [media(block), caption(block)].filter(Boolean).join(' ');
      default: return fromRichText(block.text);
    }
  };
  return (blocks ?? []).map(draw).filter(Boolean).join('\n\n');
}
