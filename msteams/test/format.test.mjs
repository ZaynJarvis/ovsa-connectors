// SPDX-License-Identifier: AGPL-3.0
// Text on its way in and out.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileSize, readMessage } from '../src/content.mjs';
import { clean } from '../src/directory.mjs';
import { pictureSize, readChoices, showReaction, toTeams } from '../src/format.mjs';
import { chatId, messageId, parseMessageId, refOf } from '../src/ids.mjs';

const html = text => readMessage({ html: text }).text;

test('Markdown goes out so that Teams shows it as it was meant', () => {
  const cases = {
    'one\ntwo\n\nthree': 'one  \ntwo\n\nthree',
    'a\n- x\n- y\nafter': 'a\n- x\n- y\n\nafter',
    '# Title\ntext\n| a | b |\n|---|---|\n| 1 | 2 |': '# Title\ntext\n\n| a | b |\n|---|---|\n| 1 | 2 |',
    '> q1\n> q2\nanswer': '> q1  \n> q2  \nanswer',
    '> - x\n> after': '> - x\n>\n> after',
    'one\n---\ntwo': 'one\n\n---\ntwo',
    '```js\nif (a < b) { $x }\n\nend\n```\nafter <b>bold</b> & `<i>`': '```js\nif (a < b) { $x }\n\nend\n```\nafter &lt;b>bold&lt;/b> & `<i>`',
    '```\nunclosed': '```\nunclosed\n```',
    '```npm i```\nthen $5': '```npm i```  \nthen \\$5',
    '```sh ~/.profile\nA=$B\n```\nthen $5': '```sh ~/.profile\nA=$B\n```\nthen \\$5',
    '~~~sh ~/.profile\nA=$B\n~~~': '~~~sh ~/.profile\nA=$B\n~~~',
    '~~~a~~ $5': '~~~a~~ \\$5',
    '```\na\n``` $b\n```\n$5': '```\na\n``` $b\n```\n\\$5',
    '1. ```\n   $A\n   ```\n2. $5': '1. ```\n   $A\n   ```\n2. \\$5',
    '> ```\n> $A\n> ```\n$5': '> ```\n> $A\n> ```\n\\$5',
    '- ```\n  unclosed': '- ```\n  unclosed\n  ```',
    // What began in a quote ends with it.
    '> ```\n> $A\nplain $5': '> ```\n> $A\n> ```\nplain \\$5',
    '> ```\nplain $5': '> ```\n> ```\nplain \\$5',
    '> 1. Run:\n>    ```sh\n>    echo $A\n>    ```\n> 2. Then $5': '> 1. Run:\n>    ```sh\n>    echo $A\n>    ```\n> 2. Then \\$5',
    // Teams would drop what is too much for the head, and take "after" for a row.
    '| a | b |\n|---|---|\n| 1 | `x | y` |\n| 2 | $P(A|B)$ |\n| 3 | 4 | 5 |\nafter': '| a | b |\n|---|---|\n| 1 | `x \\| y` |\n| 2 | $P(A\\|B)$ |\n| 3 | 4 \\| 5 |\n\nafter',
    '| `a|b` | c |\n|---|---|\n| 1 |': '| `a\\|b` | c |\n|---|---|\n| 1 |',
    '- x\n\n  | a | b |\n  |---|---|\n  | 1 | 2 | 3 |': '- x\n\n  | a | b |\n  |---|---|\n  | 1 | 2 \\| 3 |',
    // The next item of a list is no row.
    '1. Run:\n   | a | b |\n   |---|---|\n   | 1 | 2 |\n2. Then `sort x | uniq -c | sort -rn`': '1. Run:\n\n   | a | b |\n   |---|---|\n   | 1 | 2 |\n\n2. Then `sort x | uniq -c | sort -rn`',
    '- | `a|b` | c |\n  |---|---|\n  | 1 | 2 | 3 |': '- | `a\\|b` | c |\n  |---|---|\n  | 1 | 2 \\| 3 |',
    '> so:\n> | a | b |\n> |---|---|\n> | 1 | `x | y` |\n> after': '> so:\n>\n> | a | b |\n> |---|---|\n> | 1 | `x \\| y` |\n>\n> after',
    'costs $5 and $10, not $x<y$': 'costs \\$5 and \\$10, not $x<y$',
    'see <https://x.y/a?b=c&d> or <me@x.org>': 'see https://x.y/a?b=c&d or me@x.org',
    'a<br>b\n| a<br>b | c |': 'a  \nb\n| a b | c |',
  };
  for (const [from, to] of Object.entries(cases)) assert.equal(toTeams(from), to);
});

test('bold next to Chinese signs is bold', () => {
  const cases = {
    '**结论：**可以，**重点**内容': '**结论：** 可以，**重点**内容', '请用**`npm ci`**安装': '请用 **`npm ci`** 安装', '见**[文档](https://a.b)**，*（旧）*新': '见 **[文档](https://a.b)**，*（旧）* 新',
    '~~（旧价）~~新价 **a.** b 2*3*4': '~~（旧价）~~ 新价 **a.** b 2*3*4', 'https://a.b/x*（y）*z': 'https://a.b/x*（y）*z', '**结论：**OK, OK**（见下）**': '**结论：** OK, OK **（见下）**',
  };
  for (const [from, to] of Object.entries(cases)) assert.equal(toTeams(from), to);
  // Arithmetic stays as it is.
  for (const line of ['(a+b)*(c+d)*e and a*(b+c)*d', '10**-3 and 10**-6', '价格 = (单价+运费)*(1+税率)*数量']) assert.equal(toTeams(line), line);
  assert.equal(toTeams('请**@Ann Lee**看', [{ name: 'Ann Lee' }]), '请 **<at>Ann Lee</at>** 看');
});

test('mentions are placed where the name is, or in front', () => {
  const ann = { name: 'Ann Lee' };
  assert.equal(toTeams('hi @ann_lee, and @Annabel', [ann]), 'hi <at>Ann Lee</at>, and @Annabel');
  assert.equal(toTeams('hi @Ann', [{ ...ann, called: '@Ann' }]), 'hi <at>Ann Lee</at>');
  assert.equal(toTeams('- done', [ann, { name: 'R&D <x> team' }]), '<at>Ann Lee</at> <at>R&amp;D &lt;x&gt; team</at>\n\n- done');
  assert.equal(toTeams('`@Ann Lee` is code', [ann]), '<at>Ann Lee</at> `@Ann Lee` is code');
});

test('a choice is the last line of a message', () => {
  assert.deepEqual(readChoices('Above\n[choices: Which? | A | B | B]'), { question: 'Which?', options: ['A', 'B'], above: 'Above' });
  assert.equal(readChoices('[choices: Which? | A | B] and more'), null);
});

test('no text takes long', () => {
  const blanks = ' '.repeat(100_000);
  for (const text of [`a | b\n${blanks}-${blanks}x|`, '**a：'.repeat(2000), '[a]('.repeat(2000), '$a'.repeat(4000), '> '.repeat(4000), `[choices:${blanks}`]) {
    const begun = performance.now();
    toTeams(text, [{ name: 'Ann Lee' }]);
    readChoices(text);
    readMessage({ html: text.replaceAll('[a](', '<a href="') });
    assert.ok(performance.now() - begun < 2000, text.trim().slice(0, 20));
  }
});

test('what people write comes in as Markdown', () => {
  assert.equal(html('<div><div>Hello <span itemtype="http://schema.skype.com/Mention" itemscope="" itemid="0">Nova</span>&nbsp;<strong>bold </strong>x</div><div>&nbsp;</div><div>next</div></div>'), 'Hello @Nova **bold** x\n\nnext');
  assert.equal(html('<p>a</p><p>b</p><ul><li>x</li><li>y<ol start="3"><li>z</li></ol></li></ul>'), 'a\nb\n- x\n- y\n  3. z');
  assert.equal(html('<table><tbody><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4|5</td></tr></tbody></table>'), '| 1 | 2 |\n| --- | --- |\n| 3 | 4\\|5 |');
  assert.equal(html('<pre class="language-python"><code>def f():<br>  return 1 &lt; 2</code></pre><p>after <code>a*b*c</code></p>'), '```python\ndef f():\n  return 1 < 2\n```\nafter `a*b*c`');
  assert.equal(html('<p><a href="https://x.y/a_b">https://x.y/a_b</a> <a href="https://x.y">here</a> <a href="javascript:x">no</a></p>'), 'https://x.y/a_b [here](https://x.y) no');
  assert.equal(html('<p>hi <img alt="😀" itemtype="http://schema.skype.com/Emoji" src="x"> <emoji id="1" alt="🎉"></emoji></p>'), 'hi 😀 🎉');
  assert.equal(html('<h1>T</h1><blockquote>q<br>r</blockquote><p><em>i</em> <s>s</s></p>'), '# T\n> q\n> r\n*i* ~~s~~');
  assert.equal(readMessage({ plain: '<at>Nova</at> hi &amp; bye <quoted messageId="1"/>' }).text, '@Nova hi & bye');
});

test('cards, forwarded messages and quotes have words', () => {
  const card = { type: 'AdaptiveCard', body: [{ type: 'TextBlock', text: 'Title' }, { type: 'FactSet', facts: [{ title: 'A', value: 'B' }] }], actions: [{ type: 'Action.Submit', title: 'Go', data: { title: 'hidden' } }] };
  assert.equal(readMessage({ plain: 'hi', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: card }] }).text, 'hi\n[card: Title\nA\nB\nGo]');
  const quoted = { html: '<attachment id="1"></attachment><p>x</p>', attachments: [{ id: '1', contentType: 'messageReference', content: JSON.stringify({ messageId: '1', messagePreview: 'old', messageSender: { user: { id: 'a', displayName: 'Ann' } } }) }] };
  assert.deepEqual(readMessage(quoted), { files: [], quote: { id: '1', sender: { id: 'a', name: 'Ann' }, text: 'old' }, missing: false, text: 'x', type: 'text' });
  const forwarded = JSON.stringify({ originalMessageContent: '<p>the <b>news</b></p>', originalMessageSender: { user: { displayName: 'Bob' } } });
  assert.equal(readMessage({ html: '<attachment id="1"></attachment>', attachments: [{ contentType: 'forwardedMessageReference', content: forwarded }] }).text, '[forwarded from Bob: the **news**]');
  // In groups the file itself does not come along.
  assert.equal(readMessage({ html: '<p>x</p><attachment id="1"></attachment>' }).missing, true);
});

test('small things', () => {
  assert.deepEqual(['like', '1f389_partypopper', 'yes-tone3', 'something'].map(showReaction), ['👍', '🎉', '👍', 'something']);
  assert.deepEqual([0, 999, 2_400_000].map(fileSize), ['0 B', '999 B', '2.4 MB']);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 1, 0, 2, 0, 1, 0, 0, 0]);
  assert.deepEqual(pictureSize(jpeg), { type: 'image/jpeg', width: 512, height: 256 });
  assert.equal(pictureSize(Buffer.from('%PDF-1.7 something long enough')), null);
  assert.equal(clean(' a\n[b]|c=d '), 'a b c d');
  const chat = chatId('channel', '19:x@thread.tacv2');
  assert.deepEqual(parseMessageId(messageId(chat, '1790000000000')), { chat, ref: '1790000000000' });
  assert.match(refOf('1:with/odd signs'), /^x[0-9a-f]{24}$/);
  assert.equal(parseMessageId('dm_12:1'), null);
});
