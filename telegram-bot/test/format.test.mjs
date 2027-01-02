// SPDX-License-Identifier: AGPL-3.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mentionsOf, readMessage } from '../src/content.mjs';
import { keyboard, readChoices, readTopic, REACTIONS, toTelegram } from '../src/format.mjs';
import { readHtml } from './fake.mjs';

// Telegram must be able to read all of it.
const send = (markdown, people) => {
  const made = toTelegram(markdown, people);
  for (const part of made.parts) readHtml(part, false);
  if (made.rich) readHtml(made.rich, true);
  return made;
};
const regular = (markdown, people) => { const { rich, parts } = send(markdown, people); assert.equal(rich, null); return parts.join('\n---\n'); };

test('a chat message keeps its lines and its marks', () => {
  assert.equal(regular('好的，**重点：**见 [文档](https://a.b/c_(d))。\n第二行 `a < b`，*斜体* ~~删~~'), '好的，<b>重点：</b>见 <a href="https://a.b/c_(d)">文档</a>。\n第二行 <code>a &lt; b</code>，<i>斜体</i> <s>删</s>');
  assert.equal(regular('It costs $5, or $A and $B. \\*no\\* snake_case_name 2 * 3 * 4 a*b*c \\(so\\)'), 'It costs $5, or $A and $B. *no* snake_case_name 2 * 3 * 4 a*b*c (so)');
  assert.equal(regular('https://x.com/a_b_c_d and <https://x.com/e_f_g>, <b>no</b> &amp; yes<br>next'), 'https://x.com/a_b_c_d and https://x.com/e_f_g, &lt;b&gt;no&lt;/b&gt; &amp; yes\nnext');
  assert.equal(regular('![a **cat**](https://x.y/cat.png) **a *b** c*'), '<a href="https://x.y/cat.png">a <b>cat</b></a> **a *b** c*');
  assert.equal(regular('$$$ expensive\nnext'), '$$$ expensive\nnext');
  assert.equal(regular('```npm i```\nthen **go**'), '<code>npm i</code>\nthen <b>go</b>');
  assert.equal(regular('~~~~a~~ b~~ c'), '<s>~~a</s> b~~ c');
  for (const sign of ['```', '~~~']) assert.equal(regular(`${sign}sh ~/.profile\nexport A=1\n${sign}\nthen **go**`), '<pre><code class="language-sh">export A=1</code></pre>\nthen <b>go</b>');
});

test('a link that Telegram would drop shows where it leads', () => {
  assert.equal(regular('[`app.mjs`](https://x.y/app.mjs) and [`a` or b](https://x.y/a)'), '<a href="https://x.y/app.mjs">app.mjs</a> and <a href="https://x.y/a">a or b</a>');
  assert.equal(regular('**[The report](http://localhost:3000/r)**, [http://box:80](http://box:80), [log](logs/a.txt), [](x)'), '<b>The report (http://localhost:3000/r)</b>, http://box:80, log (logs/a.txt), x');
  assert.equal(regular('[write](mailto:a@b.c), [a@b.c](mailto:a@b.c) or [call](tel:+491234)'), 'write (a@b.c), a@b.c or call (+491234)');
  for (const url of ['https://{tenant}.a.b/x', 'https://a.b:PORT/x', 'https://a.b:80800', 'https://%s.a.b', 'https://[your-name].a.b/']) assert.equal(regular(`[it](${url})`), `it (${url})`);
  for (const url of ['https://a.b:8080/x', 'HTTP://[2001:db8::1]', 'https://例え.jp?x=1', 'https://me:pw@a_b.c#d', 'tg://user?id=5']) assert.equal(regular(`[it](${url})`), `<a href="${url}">it</a>`);
  assert.equal(send('# Us\n[write](mailto:a@b.c) [`x`](https://a.b) [y](http://localhost/y)').rich, '<h1>Us</h1><p><a href="mailto:a@b.c">write</a> <a href="https://a.b"><code>x</code></a> y (http://localhost/y)</p>');
  assert.equal(send(Array.from({ length: 101 }, (_, index) => `[${index}](https://a.b/${index})`).join(' ')).rich?.match(/<a /g).length, 101);
});

test('lists, code and quotes stay readable without rich formatting', () => {
  assert.equal(regular('Steps:\n1. Do this:\n```bash\nnpm i <x>\n\nexit\n```\n2. Then\n   - a\n   - b\n\n     more\n3. Last\n\nDone.'),
    'Steps:\n1. Do this:\n<pre><code class="language-bash">npm i &lt;x&gt;\n\nexit</code></pre>\n2. Then\n    • a\n    • b\n       more\n3. Last\n\nDone.');
  assert.equal(regular('> one\n> > two\n\nthree'), '<blockquote>one\ntwo</blockquote>\n\nthree');
  assert.equal(regular('- a\n\n- b\n* c\n---\nend'), '• a\n• b\n• c\n———\nend');
  assert.equal(regular('1. ```\n   npm i\n   ```\n2. Then'), '1. <pre>npm i</pre>\n2. Then');
});

test('what needs more goes out as a rich message, with a simple form to fall back on', () => {
  const { rich, parts } = send('# Report\n\n| a | 价格 |\n|:--|--:|\n| x\\|y | **5**<br>6 |\n\n- [x] done\n- [ ] open\n  1. one\n\n$$\nE = mc^2\n$$\nso $x^2$ and \\(\\alpha\\)\nthe end');
  assert.equal(rich, '<h1>Report</h1><table bordered striped><tr><th align="left">a</th><th align="right">价格</th></tr><tr><td align="left">x|y</td><td align="right"><b>5</b> 6</td></tr></table>'
    + '<ul><li><input type="checkbox" checked>done</li><li><input type="checkbox">open<ol><li>one</li></ol></li></ul><tg-math-block>E = mc^2</tg-math-block><p>so <tg-math>x^2</tg-math> and <tg-math>\\alpha</tg-math><br>the end</p>');
  assert.deepEqual(parts, ['<b>Report</b>\n\n<pre>a   | 价格\n----+-----\nx|y |  5 6</pre>\n\n☑ done\n☐ open\n   1. one\n\n<pre>E = mc^2</pre>\nso <code>x^2</code> and <code>\\alpha</code>\nthe end']);
  assert.match(send('| no | table\nhere').parts[0], /\| no \| table/);
  assert.match(send('- a | b\n  --- | ---\n  1 | 2\n- c').rich, /^<ul><li><table.*<\/table><\/li><li>c<\/li><\/ul>$/);
  assert.equal(send('`$x^2$` is code').rich, null);
  assert.equal(send('\\(so\\) and \\(x^2\\)').rich, '<p>(so) and <tg-math>x^2</tg-math></p>');
  // Telegram takes things within each other up to a depth.
  assert.equal(regular(`${'> '.repeat(9)}deep`), '<blockquote>&gt; &gt; deep</blockquote>');
  assert.equal(regular(`${'- '.repeat(9)}deep`), '• • • • • • • - - deep');
});

test('a row of a table loses nothing', () => {
  const draw = row => send(`| Task | Command |\n|---|---|\n${row}`);
  const row = source => draw(source).parts[0].split('\n')[2].replace('</pre>', '');
  assert.equal(row('| one | `sort x | uniq -c | sort -rn` |'), 'one  | sort x | uniq -c | sort -rn');
  assert.match(draw('| one | `sort x | uniq -c` |').rich, /<td align="left"><code>sort x \| uniq -c<\/code><\/td><\/tr><\/table>$/);
  assert.equal(row('| one | `a \\| b` |'), 'one  | a | b');
  assert.equal(row('| one | $P(A|B) = 1$ |'), 'one  | P(A|B) = 1');
  assert.equal(row('| one | two | three |'), 'one  | two | three');
  assert.equal(row('| ` | ` |'), '`    | `');
  assert.equal(row('| one |'), 'one  |');
  assert.match(send('| `a|b` | c |\n|---|---|\n| 1 | 2 |').rich, /<th align="left"><code>a\|b<\/code><\/th>/);
  assert.equal(regular('use `a|b`\n---\nend'), 'use <code>a|b</code>\n———\nend');
  // The next item of a list is no row.
  assert.match(send('1. Run:\n   | a | b |\n   |---|---|\n   | 1 | 2 |\n2. Then `sort x | uniq -c | sort -rn`').rich, /<\/table><\/li><li>Then <code>sort x \| uniq -c \| sort -rn<\/code><\/li><\/ol>$/);
  assert.match(send('| a | b |\n|---|---|\n| 1 | 2 |\n- x | y').rich, /<\/table><ul><li>x \| y<\/li><\/ul>$/);
});

test('a long text is cut between lines, and code stays code', () => {
  const lines = Array.from({ length: 300 }, (_, index) => `line ${index} with some words`);
  const { rich, parts } = send(['Here:', '```js', ...lines, '```', 'end'].join('\n'));
  assert.match(rich, /^<p>Here:<\/p><pre><code class="language-js">line 0/);
  assert.ok(parts.length > 1 && parts.every(part => part.includes('<pre><code class="language-js">') && readHtml(part, false).length <= 4096));
  for (const [begin, before] of [['1. ```js', '   '], ['1. Run:\n   ```js', '   '], ['> ```js', '> '], ['> - ```js', '>   '], ['> 1. Run:\n>    ```js', '>    '], ['>   - ```js', '>     ']]) {
    const listed = send([begin, ...lines.map(line => before + line), `${before}\`\`\``, '2. end', ...Array(900).fill('more')].join('\n')).parts;
    const end = listed.findIndex(part => /line 299 with some words<\/code><\/pre>(?:<\/blockquote>)?\n2\. end\nmore/.test(part));
    assert.ok(end > 0 && listed.slice(0, end + 1).every(part => /<code class="language-js">line \d/.test(part) && !/<pre><\/pre>|\n +line/.test(part)));
    assert.ok(listed.length > end + 1 && listed.slice(end + 1).every(part => /^more(?:\nmore)*$/.test(part)));
  }
  // Wherever the cut falls, no code is empty.
  for (let size = 3460; size < 3500; size += 1) {
    const words = 'x'.repeat(size);
    for (const source of [`\`\`\`\n${words}\n\`\`\`\n${'more '.repeat(300)}`, `${words}\n\`\`\`\n${'more '.repeat(8)}\n${'more '.repeat(300)}\n\`\`\``]) assert.ok(send(source).parts.every(part => !part.includes('<pre></pre>')));
  }
  assert.ok(send('x'.repeat(9000)).parts.every(part => part.length <= 4096));
  assert.ok(send('a word, '.repeat(1000)).parts.every(part => part.trim().split(' ').every(word => ['a', 'word,'].includes(word))));
  assert.ok(send('👍'.repeat(5000)).parts.every(part => part.isWellFormed()));
  const wide = ['| a | b |', '|---|---|', ...Array.from({ length: 40 }, () => `| x | ${'long '.repeat(20)} |`), `| ${'y'.repeat(900)} | z |`].join('\n');
  assert.ok(send(wide).parts.every(part => readHtml(part, false).length <= 4096));
});

test('a table that is cut begins each part with its head', () => {
  const columns = Array.from({ length: 25 }, (_, index) => index);
  const row = cells => `| ${cells.join(' | ')} |`;
  const table = [row(columns.map(column => `H${column}`)), row(columns.map(() => '---')), ...Array.from({ length: 60 }, (_, index) => row(columns.map(column => `**v${index}x${column}**`)))];
  const { parts } = send(['Before', '', ...table, '', 'After'].join('\n'));
  assert.ok(parts.length > 2 && parts.every(part => /^(?:Before\n\n)?<pre>H0 \| H1 \| .*\nv\d+x0 \| /.test(part) && !/\*\*|---/.test(part)));
  const said = parts.join('\n');
  for (let index = 0; index < 60; index += 1) for (const column of columns) assert.equal(said.split(new RegExp(`\\bv${index}x${column}\\b`)).length, 2);
  assert.match(parts.at(-1), /v59x24<\/pre>\n\nAfter$/);
  // What follows the table has no head, even if it has the same signs.
  const list = Array.from({ length: 400 }, (_, index) => `- x${index} | y`);
  assert.ok(send(['| a | b |', '|---|---|', '| 1 | 2 |', ...list].join('\n')).parts.slice(1).every(part => /^• x\d+ \| y\n/.test(part)));
  // The head stays with the line below it, wherever the cut falls.
  for (let size = 3460; size < 3490; size += 1) assert.ok(send(`${'w'.repeat(size)}\n\n| Name | Size |\n|---|---|\n${'| a file | 1 |\n'.repeat(90)}`).parts.every(part => !part.includes('---|')));
});

test('no text takes long', () => {
  const blanks = ' '.repeat(100_000);
  for (const text of [`a | b\n${blanks}-${blanks}x|`, '\\('.repeat(4000), `a|b\n-|-\n${'\\(|'.repeat(2000)}`, '>'.repeat(9000), '- '.repeat(4000), '[a]('.repeat(2000), '*a '.repeat(3000), `[topic:${blanks}`, `[choices:${blanks}`]) {
    const begun = performance.now();
    send(text);
    readTopic(text);
    readChoices(text);
    assert.ok(performance.now() - begun < 2000, text.trim().slice(0, 20));
  }
});

test('people are named where the text has them, or in front', () => {
  const people = [{ id: '1', name: 'Ann Lee', called: 'Ann_Lee' }, { id: '2', name: 'Bob', called: 'bob', username: 'bobby' }, { id: '3', name: 'Eve <x>', called: 'Eve' }];
  assert.equal(regular('@Ann_Lee and **@bob**, see @bobcat', people), '<a href="tg://user?id=3">Eve &lt;x&gt;</a> <a href="tg://user?id=1">Ann Lee</a> and <b>@bobby</b>, see @bobcat');
  assert.equal(regular('@Ann Lee, hi', [{ ...people[0], called: '@Ann Lee' }]), '<a href="tg://user?id=1">Ann Lee</a>, hi');
  assert.match(send('## Hi @Ann Lee', people.slice(0, 1)).rich, /^<h2>Hi <a href="tg:\/\/user\?id=1">Ann Lee<\/a><\/h2>$/);
  assert.equal(regular('```\ncode\n```', people.slice(1, 2)), '@bobby\n<pre>code</pre>');
  // Telegram has no mention inside a link.
  assert.equal(regular('[ask @Ann Lee](https://a.b) or [@bob](x)', people.slice(0, 2)), '<a href="tg://user?id=1">Ann Lee</a> <a href="https://a.b">ask @Ann Lee</a> or @bobby (x)');
});

test('choices become buttons, and a topic has a name', () => {
  assert.deepEqual(readChoices('Pick\n[choices: Which? | A | B | A]'), { question: 'Which?', options: ['A', 'B'], above: 'Pick' });
  assert.equal(readChoices('[choices: x | y] and more'), null);
  const rows = votes => keyboard(['A', 'Something long here'], votes, false).inline_keyboard.map(row => row.map(button => button.text));
  assert.deepEqual(rows({ 1: 'A', 2: 'A' }), [['A · 2'], ['Something long here']]);
  assert.deepEqual(readTopic('[topic: Plan B ]\n\nhello'), { name: 'Plan B', rest: '\nhello' });
  for (const none of ['see [topic: x]', '[topic: ]\nhello']) assert.equal(readTopic(none), null);
  assert.ok(Object.keys(REACTIONS).every(name => /^[A-Za-z]+$/.test(name)));
});

test('what people send is put into words', () => {
  const says = message => readMessage(message).text;
  const line = 'run x=1 now, see the page';
  assert.equal(says({ text: line, entities: [{ type: 'bold', offset: 0, length: 7 }, { type: 'code', offset: 4, length: 3 }, { type: 'text_link', offset: 21, length: 4, url: 'https://a.b' }] }), '**run `x=1`** now, see the [page](https://a.b)');
  assert.equal(says({ text: '👍 a\nb\nc', entities: [{ type: 'pre', language: 'js', offset: 3, length: 1 }, { type: 'blockquote', offset: 5, length: 1 }] }), '👍 \n```js\na\n```\n> b\nc');
  assert.equal(says({ voice: { file_id: 'v', duration: 72 } }), '[voice message, 1:12]');
  assert.equal(says({ sticker: { file_id: 's', emoji: '😀' } }), '[sticker 😀]');
  assert.equal(says({ venue: { title: 'Cafe', address: 'Main St 1', location: { latitude: 1, longitude: 2 } }, location: { latitude: 1, longitude: 2 } }), '[place: Cafe, Main St 1, 1, 2]');
  assert.equal(says({ contact: { first_name: 'Ann', phone_number: '+49 1', user_id: 5 } }), '[contact: Ann, +49 1, user_id 5]');
  assert.equal(says({ poll: { question: 'When?', options: [{ text: 'now' }, { text: 'later' }] } }), '[poll: When? | now | later]');
  assert.equal(says({ text: 'look', forward_origin: { type: 'hidden_user', sender_user_name: 'Bob' } }), '[forwarded from Bob]\nlook');
  assert.equal(says({ text: 'so?', external_reply: { origin: { type: 'channel', chat: { title: 'News' } } }, quote: { text: 'the part' } }), '[in reply to a message from News elsewhere: "the part"]\nso?');
});

test('a rich message reads as Markdown', () => {
  const paragraph = text => ({ type: 'paragraph', text });
  const message = { rich_message: { blocks: [
    { type: 'heading', size: 2, text: 'Hi' }, paragraph(['a ', { type: 'bold', text: 'b' }, ' ', { type: 'mathematical_expression', expression: 'x^2' }, ' ', { type: 'mention', text: '@ann', username: 'ann' }]),
    { type: 'list', items: [{ label: '•', blocks: [paragraph('one'), { type: 'list', items: [{ label: '1.', blocks: [paragraph('in')] }] }] }, { label: '', has_checkbox: true, is_checked: true, blocks: [paragraph('two')] }] },
    { type: 'table', cells: [[{ text: 'a', is_header: true }, { text: 'b|c' }], [{ text: '1' }, {}]] },
    { type: 'photo', photo: [{ file_id: 'p', width: 1, height: 1 }], caption: { text: 'a cat' } },
  ] } };
  const { text, files } = readMessage(message);
  assert.equal(text, '## Hi\n\na **b** $x^2$ @ann\n\n- one\n  1. in\n- [x] two\n\n| a | b\\|c |\n| --- | --- |\n| 1 |  |\n\n[picture] a cat');
  assert.deepEqual(files.map(file => [file.id, file.type, file.file]), [['1', 'image', 'p']]);
  assert.deepEqual(mentionsOf(message), [{ username: 'ann' }]);
});
