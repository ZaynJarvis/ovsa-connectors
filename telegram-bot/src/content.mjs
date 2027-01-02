// SPDX-License-Identifier: AGPL-3.0
// What a Telegram message says in words, and the files it carries.
import { fromBlocks, fromEntities, fromRichText } from './markdown.mjs';

const TEXT = 30_000;
const flat = text => String(text ?? '').replace(/\s+/g, ' ').trim();
const note = (...parts) => `[${parts.map(flat).filter(Boolean).join(', ')}]`;
const clock = seconds => (seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '');
export function fileSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1e3) return `${bytes} bytes`;
  return bytes < 1e6 ? `${Math.round(bytes / 1e3)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}
const fullName = user => flat([user?.first_name, user?.last_name].filter(Boolean).join(' '));
const originOf = origin => flat(origin?.sender_user ? fullName(origin.sender_user) : origin?.sender_user_name ?? origin?.sender_chat?.title ?? origin?.chat?.title);

const fileOf = (type, item, name, mime) => ({ type, name: flat(item.file_name) || name, mime: item.mime_type ?? mime, size: item.file_size ?? null, file: item.file_id, unique: item.file_unique_id ?? item.file_id });
const largest = sizes => [...sizes].sort((a, b) => a.width * a.height - b.width * b.height).at(-1);

// The file of a message or of a block in one, with what there is to say about it.
function mediaOf({ photo, video, animation, video_note: round, audio, voice, voice_note: voiceNote, document, sticker }) {
  const speech = voice ?? voiceNote;
  if (animation) return { file: fileOf('video', animation, 'animation.mp4', 'video/mp4'), words: '[GIF]' };
  if (photo) return { file: fileOf('image', largest(photo), 'photo.jpg', 'image/jpeg'), words: '' };
  if (video) return { file: fileOf('video', video, 'video.mp4', 'video/mp4'), words: note('video', clock(video.duration)) };
  if (round) return { file: fileOf('video', round, 'video.mp4', 'video/mp4'), words: note('video message', clock(round.duration)) };
  if (speech) return { file: fileOf('audio', speech, 'voice.ogg', 'audio/ogg'), words: note('voice message', clock(speech.duration)) };
  if (audio) return { file: fileOf('audio', audio, 'audio.mp3', 'audio/mpeg'), words: note(`audio: ${[audio.performer, audio.title].filter(Boolean).join(' – ') || audio.file_name || 'unnamed'}`, clock(audio.duration)) };
  if (sticker) {
    // What moves cannot be looked at, its preview can.
    const moving = sticker.is_animated || sticker.is_video;
    const item = moving ? sticker.thumbnail : sticker;
    return { file: item ? fileOf('sticker', item, 'sticker.webp', moving ? undefined : 'image/webp') : null, words: `[sticker${sticker.emoji ? ` ${sticker.emoji}` : ''}]` };
  }
  if (document) return { file: fileOf('file', document, 'file'), words: note(`file: ${flat(document.file_name) || 'unnamed'}`, fileSize(document.file_size)) };
  return null;
}

function others(message) {
  const { venue, location, contact, poll, checklist, dice, story, game, invoice, giveaway, paid_media: paid, widget } = message;
  const at = place => `${place.latitude}, ${place.longitude}`;
  if (venue) return note(`place: ${flat(venue.title)}`, venue.address, at(venue.location));
  if (location) return note(`${location.live_period ? 'live ' : ''}location: ${at(location)}`);
  if (contact) return note(`contact: ${fullName(contact)}`, contact.phone_number, contact.user_id && `user_id ${contact.user_id}`);
  if (poll) return `[poll: ${[poll.question, ...poll.options.map(option => option.text)].map(flat).join(' | ')}]`;
  if (checklist) return [`[checklist: ${flat(checklist.title)}]`, ...checklist.tasks.map(task => `- [${task.completion_date ? 'x' : ' '}] ${flat(task.text)}`)].join('\n');
  if (dice) return note(`dice: ${dice.emoji} ${dice.value}`);
  if (story) return note(`story from ${flat(story.chat?.title) || fullName(story.chat)}`);
  if (game) return note(`game: ${game.title}`);
  if (invoice) return note(`invoice: ${invoice.title}`, invoice.description);
  if (giveaway) return '[giveaway]';
  if (paid) return '[paid media]';
  return widget ? '[widget]' : '';
}

// A reply to something outside this chat, or to a part of a message.
function about({ external_reply: outside, quote, reply_to_story: story }) {
  const part = flat(quote?.text || fromRichText(quote?.rich_texts));
  if (outside) return `[in reply to a message${originOf(outside.origin) && ` from ${originOf(outside.origin)}`} elsewhere${part || mediaOf(outside) ? `: ${part ? `"${part}"` : mediaOf(outside).words || '[picture]'}` : ''}]`;
  if (story) return '[in reply to a story]';
  return quote?.is_manual && part ? `[about the part "${part}"]` : '';
}

// The text is what the sender says; `about` and the origin of a forwarded message
// stand in front of it.
export function readMessage(message) {
  const files = [];
  const add = found => { if (found?.file) files.push(found.file); return found?.words ?? ''; };
  const body = message.rich_message ? fromBlocks(message.rich_message.blocks, block => add(mediaOf(block)) || '[picture]')
    : fromEntities(message.text ?? message.caption ?? '', message.entities ?? message.caption_entities);
  const media = mediaOf(message);
  const words = [add(media), others(message), body.trim()].filter(Boolean).join('\n');
  const origin = message.forward_origin && !message.is_automatic_forward ? `[forwarded${originOf(message.forward_origin) && ` from ${originOf(message.forward_origin)}`}]` : '';
  return {
    text: [origin, about(message), words].filter(Boolean).join('\n').slice(0, TEXT),
    files: files.slice(0, 20).map((file, index) => ({ id: String(index + 1), ...file })),
    type: files[0]?.type ?? (message.location ? 'location' : 'text'),
  };
}

// Who a text names: @usernames, and people picked from the list who have none.
export function mentionsOf(message) {
  const text = message.text ?? message.caption ?? '';
  const found = [];
  const walk = part => {
    if (Array.isArray(part)) part.forEach(walk);
    else if (part && typeof part === 'object') {
      if (part.type === 'mention') found.push({ username: String(part.username).replace(/^@/, '') });
      else if (part.type === 'text_mention') found.push({ user: part.user });
      else if (part.type === 'bot_command') found.push({ username: /@(\w+)$/.exec(part.bot_command)?.[1] });
      Object.values(part).forEach(walk);
    }
  };
  for (const { type, offset, length, user } of message.entities ?? message.caption_entities ?? []) {
    const part = text.slice(offset, offset + length);
    if (type === 'mention') found.push({ username: part.slice(1) });
    else if (type === 'bot_command') found.push({ username: /@(\w+)$/.exec(part)?.[1] });
    else if (type === 'text_mention') found.push({ user });
  }
  walk(message.rich_message?.blocks);
  return found.filter(one => one.user || one.username);
}
