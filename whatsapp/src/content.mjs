// SPDX-License-Identifier: AGPL-3.0
// What a WhatsApp message says in words, and the file it carries.
import { getContentType, getPollCreationMessage, normalizeMessageContent, proto, toNumber } from 'baileys';

const TEXT = 30_000;
const line = text => String(text ?? '').replace(/\s+/g, ' ').trim();
const note = (...parts) => `[${parts.map(line).filter(Boolean).join(', ')}]`;
const join = (...parts) => parts.map(part => String(part ?? '').trim()).filter(Boolean).join('\n');
const clock = seconds => (seconds ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '');
const day = seconds => (seconds > 0 && seconds < 8.64e12 ? `${new Date(seconds * 1000).toISOString().slice(0, 16)}Z` : '');
export function fileSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1e3) return `${bytes} bytes`;
  return bytes < 1e6 ? `${Math.round(bytes / 1e3)} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

// Nothing of these shows up as a message in the chat. A scheduled one (conditional
// reveal) comes again when it is due, and can be read then.
const SILENT = new Set(['protocolMessage', 'reactionMessage', 'encReactionMessage', 'pollUpdateMessage', 'pollAddOptionMessage',
  'pinInChatMessage', 'keepInChatMessage', 'secretEncryptedMessage', 'albumMessage', 'deviceSentMessage', 'encCommentMessage',
  'encEventResponseMessage', 'stickerSyncRmrMessage', 'callLogMesssage', 'bcallMessage', 'placeholderMessage',
  'rootSecretDistributeMessage', 'conditionalRevealMessage', 'scheduledCallEditMessage', 'statusMentionMessage', 'groupStatusMentionMessage']);

// Parts of something the chat shows as one: the HD copy of a picture, the
// pictures of a poll, the clip of a moving photo.
const PARTS = new Set(Object.entries(proto.MessageAssociation.AssociationType)
  .filter(([name]) => /_DUAL_UPLOAD$|^(?:MEDIA_POLL|MOTION_PHOTO)$/.test(name)).map(([, value]) => value));

const MEDIA = {
  imageMessage: ['image', 'photo.jpg'], instantImageMessage: ['image', 'photo.jpg'],
  videoMessage: ['video', 'video.mp4'], ptvMessage: ['video', 'video.mp4'], instantVideoMessage: ['video', 'video.mp4'],
  audioMessage: ['audio', 'audio.ogg'], documentMessage: ['file', 'file'], stickerMessage: ['sticker', 'sticker.webp'],
};

function contact({ displayName, vcard } = {}) {
  const numbers = [...String(vcard ?? '').matchAll(/^(?:item\d+\.)?TEL[^:\n]*:(.+)$/gim)].map(match => {
    const id = /waid=(\d+)/.exec(match[0])?.[1];
    return id ? `+${id}` : match[1];
  });
  return note(`contact: ${line(displayName)}`, ...new Set(numbers));
}
const place = ({ name, address, degreesLatitude, degreesLongitude } = {}) =>
  [line(name), line(address), degreesLatitude !== undefined && degreesLatitude !== null ? `${degreesLatitude}, ${degreesLongitude}` : ''];

function words(kind, part, message) {
  const poll = getPollCreationMessage(message);
  if (poll) return `[poll: ${[poll.name, ...(poll.options ?? []).map(option => option.optionName)].map(line).join(' | ')}]`;
  switch (kind) {
    case 'conversation': return part;
    case 'extendedTextMessage': return part.text;
    case 'imageMessage': case 'instantImageMessage': return part.caption;
    case 'videoMessage': case 'instantVideoMessage': return join(part.gifPlayback ? '[GIF]' : '', part.caption);
    case 'ptvMessage': return note('video message', clock(part.seconds));
    case 'audioMessage': return note(part.ptt ? 'voice message' : 'audio', clock(part.seconds));
    case 'documentMessage':
      return join(note(`file: ${line(part.fileName || part.title) || 'unnamed'}`, fileSize(toNumber(part.fileLength))), part.caption);
    case 'stickerMessage': return '[sticker]';
    case 'locationMessage': return note('location', ...place(part));
    case 'liveLocationMessage': return join(note('live location', ...place(part)), part.caption);
    case 'contactMessage': return contact(part);
    case 'contactsArrayMessage': return (part.contacts ?? []).map(contact).join('\n');
    case 'eventMessage':
      return join(note(`${part.isCanceled ? 'cancelled ' : ''}event: ${line(part.name)}`, day(toNumber(part.startTime)),
        ...place(part.location ?? undefined).slice(0, 2), part.joinLink), part.description);
    case 'groupInviteMessage': return join(note(`invitation to the group ${line(part.groupName)}`), part.caption);
    case 'buttonsMessage': return join(part.text, part.contentText, part.footerText);
    case 'listMessage': return join(part.title, part.description, part.footerText);
    case 'templateMessage': {
      const filled = part.hydratedTemplate ?? part.hydratedFourRowTemplate ?? {};
      return join(filled.hydratedTitleText, filled.hydratedContentText, filled.hydratedFooterText);
    }
    case 'interactiveMessage': return join(part.header?.title, part.body?.text, part.footer?.text);
    case 'buttonsResponseMessage': case 'templateButtonReplyMessage': return part.selectedDisplayText;
    case 'listResponseMessage': return join(part.title, part.description);
    case 'interactiveResponseMessage': return part.body?.text;
    case 'productMessage': return join(note(`product: ${line(part.product?.title)}`), part.body);
    case 'orderMessage': return join(note(`order: ${part.itemCount ?? 0} items`, part.orderTitle), part.message);
    default: return `[a WhatsApp ${kind.replace(/V\d+$/, '').replace(/Messs?age$/, '').replace(/([A-Z])/g, ' $1').toLowerCase().trim()}, not readable here]`;
  }
}

// Null for what does not show up as a message (a reaction, a vote, a notice).
export function read(content, key = {}) {
  const message = normalizeMessageContent(content);
  const kind = getContentType(message);
  if (!kind) return key.isViewOnce ? { type: 'text', text: '[view-once message, readable on the phone only]', file: null, mentions: [], quote: null } : null;
  if (SILENT.has(kind) || [content, message].some(one => PARTS.has(one.messageContextInfo?.messageAssociation?.associationType))) return null;
  const part = message[kind];
  const context = part?.contextInfo ?? {};
  const media = MEDIA[kind];
  const text = String(words(kind, part, message) ?? '').trim().slice(0, TEXT);
  const file = media ? {
    type: media[0], name: line(part.fileName || part.title) || media[1], mime: line(part.mimetype).split(';')[0] || 'application/octet-stream',
    size: toNumber(part.fileLength) || null,
  } : null;
  if (!text && !file) return null;
  return {
    type: file?.type ?? 'text', text: context.isForwarded && text ? `[forwarded] ${text}` : text || (context.isForwarded ? '[forwarded]' : ''),
    file, mentions: context.mentionedJid ?? [],
    quote: context.stanzaId ? { id: context.stanzaId, participant: context.participant ?? null, content: context.quotedMessage ?? null } : null,
    expires: context.expiration ?? null,
  };
}

// Mentions are numbers in the text (@4915…); people get their names back.
export function nameMentions(text, people) {
  const names = new Map(people.map(({ user, name }) => [user, name]));
  return text.replace(/@(\d{5,20})/g, (found, user) => (names.has(user) ? `@${names.get(user)}` : found));
}
