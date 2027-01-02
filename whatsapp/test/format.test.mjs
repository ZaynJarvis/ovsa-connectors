// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proto } from 'baileys';
import { read } from '../src/content.mjs';
import { directive, placeMentions, toWhatsApp } from '../src/format.mjs';
import { messageId, parseMessageId, phoneNumber, refOf } from '../src/ids.mjs';

test('Markdown becomes what WhatsApp shows', () => {
  for (const [from, to] of [
    ['# Title', '*Title*'], ['## **Bold** title ##', '*Bold title*'], ['**b** *i* __b__ _i_ ~~s~~', '*b* _i_ *b* _i_ ~s~'],
    ['***both***', '*_both_*'], ['这是**重点**内容', '这是 *重点* 内容'], ['`a*b*c` snake_case_name 2*3*4', '`a*b*c` snake_case_name 2*3*4'],
    ['[site](https://a.b/c_d_e) <https://q.w>', 'site (https://a.b/c_d_e) https://q.w'], ['[https://a.b](https://a.b)', 'https://a.b'],
    ['- [ ] todo\n* [x] done\n+ item', '- ☐ todo\n- ☑ done\n- item'], ['a\n\n---\n\nb', 'a\n\nb'],
    ['| A | B |\n|---|---|\n| 1 | **2** |\nafter', '*A | B*\n1 | *2*\nafter'], ['```js\nconst a = **b**;\n```\nx', '```const a = **b**;```\nx'],
    ['| Do | How |\n|-|-|\n| count | `a \\| b | c` |', '*Do | How*\ncount | `a | b | c`'], ['~~~sh ~/.profile\nexport A=1\n~~~\nthen **go**', '```export A=1```\nthen *go*'],
    ['~~~a~~ b\nc', '~~a~ b\nc'], ['```\na\n``` b\n\n\nc\n```', '```a\n``` b\n\n\nc```'],
    ['1. ```sh\n   npm i\n   ```\n2. Then **go**', '1. ```npm i```\n2. Then *go*'], ['* ```\n  a:\n    > b\n  ```\nend', '-\n```a:\n  > b```\nend'],
    ['> ```\n> __x__ = 1\n> ```\nend', '```__x__ = 1```\nend'], ['## The `__init__` of __x__', '*The `__init__` of x*'],
    ['| **A** | B |\n|---|---|\n| 1 | 2 |', '*A | B*\n1 | 2'], ['| | |\n|---|---|\n| 1 | 2 |', '1 | 2'],
    ['> | A | B |\n> |---|---|\n> | 1 | 2 |\nend', '> *A | B*\n> 1 | 2\nend'], ['* | A | B |\n  |---|---|\n  | 1 | 2 |', '- *A | B*\n1 | 2'],
    ['a \\*literal\\* b', 'a *literal* b'], ['> **q**', '> *q*'], ['```npm i```\nthen **go**', '`npm i`\nthen *go*'],
    ['## Why 2**10 is 1024', '*Why 2**10 is 1024*'], ['| a | b |\n|---|---|\n| `make || true` | 2**10 |', '*a | b*\n`make || true` | 2**10'],
    // The next item of a list is no row.
    ['1. Run:\n   | a | b |\n   |---|---|\n   | 1 | 2 |\n2. Then `sort x | uniq -c`\n3. **Go**', '1. Run:\n*a | b*\n1 | 2\n2. Then `sort x | uniq -c`\n3. *Go*'],
    ['| a | b |\n|---|---|\n| 1 | 2 |\n* x | y', '*a | b*\n1 | 2\n- x | y'],
    // Code keeps its shape where it is not set in as it should be, and ends with its quote.
    ['1. ```python\ndef f():\n    return 1\n```', '1.\n```def f():\n    return 1```'], ['- ```\n    a\n\n      b\n  ```', '-\n```  a\n\n    b```'],
    ['>  ```\n>  a\n>    b\n>  ```\nend', '```a\n  b```\nend'], ['> ```\n> code\nplain **bold**', '```code```\nplain *bold*'],
  ]) assert.equal(toWhatsApp(from), to);
});

test('no text takes long', () => {
  const blanks = ' '.repeat(100_000);
  for (const text of [`a | b\n${blanks}-${blanks}x|`, '**a '.repeat(2000), '[a]('.repeat(2000), '> '.repeat(4000), `[group:${blanks}`]) {
    const begun = performance.now();
    toWhatsApp(text);
    directive(text);
    assert.ok(performance.now() - begun < 2000, text.trim().slice(0, 20));
  }
});

test('mentions are placed where the name is, or in front', () => {
  const people = [{ name: 'Alice_Smith', user: '111' }, { name: 'Jess', user: '222' }];
  assert.equal(placeMentions('hi @Alice Smith and @jess', people), 'hi @111 and @222');
  assert.equal(placeMentions('hello @Jessica', people), '@111 @222 hello @Jessica');
  assert.equal(placeMentions('hi @Jess', [{ name: '@Jess', user: '222' }]), 'hi @222');
});

test('the first line of a message can be an order', () => {
  assert.deepEqual(directive('[group: Order 7 | +49 151 2345678, Alice，owner]\nHello\nall'), { kind: 'group', name: 'Order 7', people: ['+49 151 2345678', 'Alice', 'owner'], rest: 'Hello\nall' });
  assert.deepEqual(directive('[add: Bob | Eve]'), { kind: 'add', people: ['Bob', 'Eve'], rest: '' });
  assert.deepEqual(directive('[poll: Lunch? | Pizza | Sushi]'), { kind: 'poll', question: 'Lunch?', options: ['Pizza', 'Sushi'], rest: '' });
  for (const text of ['hello', 'see [group: x | y]', '[grouping: a]', '[link](https://a.b)']) assert.equal(directive(text), null);
});

test('ids and numbers', () => {
  assert.deepEqual(parseMessageId(messageId('123@lid', '3EB0AB')), { chat: '123@lid', ref: '3EB0AB' });
  for (const text of ['', 'wa:1@lid', 'wa:1@lid:a b', 'tg:1:2']) assert.equal(parseMessageId(text), null);
  assert.match(refOf('an id with spaces'), /^x[0-9a-f]{32}$/);
  assert.equal(phoneNumber('+49 (151) 234-5678'), '+491512345678');
  assert.equal(phoneNumber('0049 151 2345678'), '+491512345678');
  for (const text of ['15123456789', 'Alice', '+12', '+0123456789']) assert.equal(phoneNumber(text), null);
});

test('every kind of message has words', () => {
  const say = content => read(content)?.text;
  assert.equal(say({ audioMessage: { ptt: true, seconds: 72 } }), '[voice message, 1:12]');
  assert.equal(say({ documentWithCaptionMessage: { message: { documentMessage: { fileName: 'a\nb.pdf', fileLength: 1500, caption: 'read' } } } }), '[file: a b.pdf, 2 KB]\nread');
  assert.equal(say({ locationMessage: { name: 'Café', degreesLatitude: 52.5, degreesLongitude: 13.4 } }), '[location, Café, 52.5, 13.4]');
  assert.equal(say({ contactMessage: { displayName: 'Bob', vcard: 'BEGIN:VCARD\nFN:Bob\nitem1.TEL;waid=4915112345:+49 151 12345\nEND:VCARD' } }), '[contact: Bob, +4915112345]');
  assert.equal(say({ pollCreationMessageV3: { name: 'Lunch?', options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }] } }), '[poll: Lunch? | Pizza | Sushi]');
  assert.equal(say({ eventMessage: { name: 'Demo', startTime: 1_800_000_000, location: { name: 'Office' } } }), '[event: Demo, 2027-01-15T08:00Z, Office]');
  assert.equal(say({ groupInviteMessage: { groupName: 'Team', caption: 'join us' } }), '[invitation to the group Team]\njoin us');
  assert.equal(say({ buttonsResponseMessage: { selectedDisplayText: 'Yes' } }), 'Yes');
  assert.equal(say({ requestPaymentMessage: { amount1000: 1 } }), '[a WhatsApp request payment, not readable here]');
  assert.equal(say({ ephemeralMessage: { message: { conversation: 'gone soon' } } }), 'gone soon');
  assert.equal(say({ eventMessage: { name: 'Demo', startTime: Number.MAX_SAFE_INTEGER } }), '[event: Demo]');
  const { HD_IMAGE_DUAL_UPLOAD, MEDIA_ALBUM } = proto.MessageAssociation.AssociationType;
  const picture = associationType => ({ imageMessage: { caption: 'look' }, messageContextInfo: { messageAssociation: { associationType } } });
  assert.equal(say(picture(MEDIA_ALBUM)), 'look');
  for (const content of [null, {}, { protocolMessage: {} }, { reactionMessage: { text: '👍' } }, { senderKeyDistributionMessage: {} }, { albumMessage: {} },
    { conditionalRevealMessage: {} }, picture(HD_IMAGE_DUAL_UPLOAD)]) assert.equal(read(content), null);
  assert.match(read(undefined, { isViewOnce: true }).text, /view-once/);
});
