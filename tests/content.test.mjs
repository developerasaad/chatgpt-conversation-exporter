// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { normalize, select } from '../src/conversation.ts';
import { formatDocument, plainText } from '../src/formats.ts';
import { filename, optionsFrom, savedChat, safeFilename } from '../src/model.ts';
import { assetId, image, multimodal, record, secondAssetId, signal } from './fixtures.mjs';

const load = records => normalize({ title: 'Example', chunks: [records] }, signal());

test('normalization preserves chronology, leading output, separate responses, images, and ID semantics', async () => {
  const first = record('u', 'user', multimodal('    before\n', image(assetId), { content_type: 'text', text: 'after  ' }));
  const generated = {
    ...image(secondAssetId),
    metadata: { dalle: { gen_id: 'test-generation', prompt: 'private tool data' } },
  };
  const records = [
    record('prelude', 'assistant', 'Welcome'),
    record('s', 'system', 'system-only'),
    record('d', 'developer', 'developer-only'),
    first,
    { message: { ...first }, id: 'same-wrapper-id-does-not-matter' },
    record('hidden', 'assistant', 'hidden-only', { metadata: { is_visually_hidden_from_conversation: true } }),
    record('user-system', 'user', 'user-system-only', { metadata: { is_user_system_message: true } }),
    record('redacted', 'user', 'redacted-only', { metadata: { is_redacted: true } }),
    record('reasoning', 'assistant', 'reasoning-only', { channel: 'analysis' }),
    record('preamble', 'assistant', 'preamble-only', { metadata: { is_thinking_preamble_message: true } }),
    record('recipient', 'assistant', 'tool command only', { recipient: 'python' }),
    record('context', 'assistant', { content_type: 'model_editable_context', text: 'internal' }),
    record('tool', 'tool', 'tool-only'),
    record('not-generated', 'tool', multimodal(image(assetId), 'raw tool output')),
    record('visible', 'tool', multimodal('tool-only text', generated)),
    record('a', 'assistant', 'same phrase'),
    record('b', 'assistant', 'same phrase'),
    record(undefined, 'assistant', 'same phrase'),
    record(undefined, 'assistant', 'same phrase'),
    record('empty', 'assistant', '   \n'),
    record('u2', 'user', multimodal(image(secondAssetId)), {
      metadata: { attachments: [{ id: secondAssetId, name: 'duplicate.jpg', mime_type: 'image/jpeg' }] },
    }),
    record('u3', 'user', 'unanswered'),
  ];
  const result = await load(records);
  const [prelude, exchange, imageOnly, unanswered] = result.exchanges;
  assert.equal(result.exchanges.length, 4);
  assert.equal(prelude.user, null);
  assert.equal(prelude.assistants[0].parts[0].text, 'Welcome');
  assert.deepEqual(exchange.user.parts, [
    { type: 'text', text: '    before\n' }, { type: 'asset', id: assetId }, { type: 'text', text: 'after  ' },
  ]);
  assert.equal(exchange.assistants.length, 5);
  assert.deepEqual(exchange.assistants[0], { role: 'assistant', parts: [{ type: 'asset', id: secondAssetId }] });
  assert.ok(exchange.assistants.slice(1).every(answer => answer.parts[0].text === 'same phrase'));
  assert.deepEqual(imageOnly.user.parts, [{ type: 'asset', id: secondAssetId }]);
  assert.deepEqual(unanswered.assistants, []);
  assert.doesNotMatch(JSON.stringify(result), /private tool data|raw tool output|redacted-only|same-wrapper-id/);
});

test('structural validation rejects conflicting IDs and unresolved visibility', async () => {
  const message = record('a', 'assistant', 'one');
  await assert.rejects(load([message, record('a', 'assistant', 'two')]), { code: 'history' });
  await assert.rejects(load([message, record('a', 'assistant', 'one', {
    metadata: { is_visually_hidden_from_conversation: true },
  })]), { code: 'history' });
  await assert.rejects(load([null]), { code: 'schema' });
  await assert.rejects(load([record('a', 'observer', 'unknown role')]), { code: 'schema' });
  await assert.rejects(load([record('a', 'assistant', { content_type: 'unclassified_record', text: 'unknown' })]),
    { code: 'schema' });
  await assert.rejects(load([record('a', 'assistant', { content_type: 'text', parts: [false] })]), { code: 'schema' });
});

test('known visible non-text forms keep extractable text and an in-place marker', async () => {
  const result = await load([record('a', 'user', multimodal(
    { content_type: 'audio_transcription', text: 'audio words' },
    { content_type: 'video_asset_pointer' },
    { content_type: 'new_visible_part', text: 'extractable' },
    'plain text',
  ), { metadata: { attachments: [{ id: secondAssetId, mime_type: 'image/png' }, { id: 'pdf', mime_type: 'application/pdf' }] } })]);
  assert.deepEqual(result.exchanges[0].user.parts, [
    { type: 'text', text: 'audio words' },
    { type: 'marker', reason: 'unsupported', description: 'Audio content is not supported' },
    { type: 'marker', reason: 'unsupported', description: 'Video content is not supported' },
    { type: 'text', text: 'extractable' },
    { type: 'marker', reason: 'unsupported', description: 'Unsupported message content' },
    { type: 'text', text: 'plain text' },
    { type: 'asset', id: secondAssetId, boundary: true },
  ]);
});

test('all ranges operate on counted exchanges after grouping', async () => {
  const records = [record('prelude', 'assistant', 'welcome')];
  for (let index = 1; index <= 60; index++) {
    records.push(record('u' + index, 'user', String(index)), record('a' + index, 'assistant', 'reply'));
  }
  const conversation = await load(records);
  assert.equal(select(conversation, { kind: 'all' }).exchanges.length, 61);
  for (const size of [10, 20, 50]) {
    const range = select(conversation, { kind: String(size) }).exchanges;
    assert.equal(range.length, size);
    assert.equal(range[0].user.parts[0].text, String(61 - size));
    assert.equal(range.at(-1).user.parts[0].text, '60');
  }
  assert.equal(select(conversation, { kind: 'custom', count: '1' }).exchanges.length, 1);
  const oversized = select(conversation, { kind: 'custom', count: String(Number.MAX_SAFE_INTEGER) }).exchanges;
  assert.equal(oversized.length, 60);
  assert.equal(oversized[0].user.parts[0].text, '1');
  assert.throws(() => select({ title: 'Prelude only', exchanges: [conversation.exchanges[0]] }, { kind: '20' }),
    { code: 'empty' });
  assert.throws(() => select({ title: 'Empty', exchanges: [] }, { kind: 'all' }), { code: 'empty' });
});

test('options, source URLs and filenames are validated at their boundaries', () => {
  for (const invalid of ['', ' ', '-1', '+1', '00', '1e2', '2.2', '0x2', ' 1', '9007199254740992', '١', 8]) {
    assert.equal(optionsFrom({ format: 'txt', range: { kind: 'custom', count: invalid }, images: false }), undefined);
  }
  const options = optionsFrom({ range: { kind: 'custom', count: '001' }, format: 'html', images: true, extra: 'ignored' });
  assert.deepEqual(options, { range: { kind: 'custom', count: '1' }, format: 'html', images: true });
  assert.equal(optionsFrom({ ...options, images: 'true' }), undefined);
  assert.equal(optionsFrom({ ...options, format: 'pdf' }), undefined);
  assert.deepEqual(savedChat('https://chatgpt.com/g/valid-slug/c/conversation-id?example=discarded#reference'), {
    id: 'conversation-id', url: 'https://chatgpt.com/g/valid-slug/c/conversation-id',
  });
  for (const invalid of [
    'https://other.example/c/conversation', 'http://chatgpt.com/c/conversation', 'https://chatgpt.com/',
    'https://chatgpt.com/c/', 'https://chatgpt.com/share/c/conversation', 'https://chatgpt.com/c/conversation/extra',
    'https://chatgpt.com/c/conversation?temporary-chat=true', 'https://user@chatgpt.com/c/conversation',
  ]) assert.equal(savedChat(invalid), undefined);
  assert.equal(filename('..\\.\u202eپاسخ:?  ...', { kind: '20' }, 'txt'), 'پاسخ-last-20.txt');
  assert.equal(filename('NUL.md', { kind: 'all' }, 'md'), 'ChatGPT.md');
  assert.equal(filename('LPT¹', { kind: 'all' }, 'zip'), 'ChatGPT.zip');
  const long = filename('🪐'.repeat(150), { kind: 'custom', count: String(Number.MAX_SAFE_INTEGER) }, 'json');
  assert.ok(new TextEncoder().encode(long).byteLength <= 180 && safeFilename(long));
  assert.match(long, /-last-9007199254740991\.json$/);
  assert.doesNotMatch(long, /\ufffd/);
  assert.equal(safeFilename('a/b.txt'), false);
});

const prose = [
  '# Heading **bold** and *emphasis*',
  '',
  '- First _item_',
  '  - Nested [link](https://example.test/a?q=1 "A title")',
  '',
  '| A | B |',
  '| --- | --- |',
  '| written **cell** | `a_b` |',
  '',
  'English and Ελληνικά and مرحبا  ',
  'new line with \\(x_{ij} * y\\) and $a_b$.',
  '',
  '$$',
  '\\frac{a_b}{c} = d',
  '$$',
  '',
  '```python',
  'def tally():',
  '    return "a_*"  ',
  '```',
  '',
  '<script>alert(1)</script>',
  '![pixel](https://outside.test/image.png)',
  '[blocked](javascript:alert%281%29)',
].join('\n');

const model = {
  title: 'Example <title> مرحبا',
  exchanges: [
    {
      user: {
        role: 'user', parts: [
          { type: 'text', text: prose },
          { type: 'image', path: 'images/image-001.png' },
          { type: 'text', text: 'After image.' },
        ],
      },
      assistants: [
        { role: 'assistant', parts: [{ type: 'text', text: '```sh\n  echo one' }] },
        { role: 'assistant', parts: [{ type: 'marker', reason: 'unavailable' }, { type: 'text', text: 'Last response.' }] },
      ],
    },
  ],
};

test('all four formats preserve selected order, messages, images, code, math, links and Unicode', async () => {
  const dom = new JSDOM();
  try {
    const outputs = {};
    for (const format of ['txt', 'md', 'json', 'html']) {
      const blob = await formatDocument(model, format, signal(), dom.window);
      outputs[format] = await blob.text();
      const ordered = ['Heading', 'def tally()', 'images/image-001.png', 'After image.', 'echo one',
        format === 'json' ? '"unavailable"' : '[Image unavailable]', 'Last response.'];
      let position = -1;
      for (const value of ordered) {
        const found = outputs[format].indexOf(value, position + 1);
        assert.ok(found > position, format + ' preserves the order of ' + value);
        position = found;
      }
      assert.match(outputs[format], /Ελληνικά and مرحبا/);
      assert.match(outputs[format], /https:\/\/example\.test\/a\?q=1/);
    }
    assert.deepEqual(JSON.parse(outputs.json), { schemaVersion: 1, ...model });
    assert.equal(outputs.json, await (await formatDocument(model, 'json', signal())).text());
    assert.ok(outputs.md.includes(prose));
    assert.match(outputs.md, /```sh\n  echo one\n```\n\n---\n\n## ChatGPT/);
    assert.equal([...outputs.md.matchAll(/^## ChatGPT$/gm)].length, 2);
    assert.match(outputs.txt, /User:\nHeading bold and emphasis/);
    assert.match(outputs.txt, /- First item\n  - Nested link \(https:\/\/example\.test\/a\?q=1\) "A title"/);
    assert.match(outputs.txt, /\| A \| B \|\n\| --- \| --- \|\n\| written cell \| a_b \|/);
    assert.match(outputs.txt, /\[python\]\ndef tally\(\):\n    return "a_\*"  /);
    assert.match(outputs.txt, /\\\(x_\{ij\} \* y\\\) and \$a_b\$/);
    assert.match(outputs.txt, /\$\$\n\\frac\{a_b\}\{c\} = d\n\$\$/);
    assert.equal([...outputs.txt.matchAll(/^ChatGPT:$/gm)].length, 2);

    const html = new JSDOM(outputs.html);
    try {
      const document = html.window.document;
      assert.equal(document.title, model.title);
      assert.deepEqual([...document.querySelectorAll('section>h2')].map(node => node.textContent),
        ['User', 'ChatGPT', 'ChatGPT']);
      assert.equal(document.querySelector('img')?.getAttribute('src'), 'images/image-001.png');
      assert.equal(document.querySelectorAll('img').length, 1);
      assert.ok(document.querySelector('table tbody td')?.textContent.includes('written cell'));
      assert.match(document.querySelector('pre')?.textContent, /    return "a_\*"  /);
      assert.match(document.querySelector('section')?.textContent, /\\\(x_\{ij\} \* y\\\)/);
      assert.match(document.querySelector('section')?.textContent, /<script>alert\(1\)<\/script>/);
      assert.equal(document.querySelector('script, iframe, svg, link, object'), null);
      assert.deepEqual([...document.querySelectorAll('a')].map(link => link.getAttribute('href')),
        ['https://example.test/a?q=1']);
      assert.match(document.querySelector('meta[http-equiv="Content-Security-Policy"]').content, /default-src 'none'/);
      assert.doesNotMatch(outputs.html, /src="https:|href="javascript:/i);
    } finally {
      html.window.close();
    }
  } finally {
    dom.window.close();
  }
});

test('Markdown leaves an incomplete literal block in place and closes it before subsequent role headings', async () => {
  for (const [source, suffix] of [
    ['~~~js\n  let x = 1;', '\n~~~'],
    ['<!-- unfinished', '\n-->'],
    ['<pre>unfinished', '\n</pre>'],
  ]) {
    const conversation = { title: '', exchanges: [{
      user: { role: 'user', parts: [{ type: 'text', text: source }] },
      assistants: [{ role: 'assistant', parts: [{ type: 'text', text: 'Continue.' }] }],
    }] };
    const document = await (await formatDocument(conversation, 'md', signal())).text();
    assert.ok(document.includes(source + suffix + '\n\n---\n\n## ChatGPT'));
  }
  assert.equal(plainText('Price is $12.50.\n\n    indented `code`  '),
    'Price is $12.50.\n\n    indented `code`  ');
});

test('overflowing table rows retain every cell in TXT and HTML', async () => {
  const original = '| A | B |\n| --- | --- |\n| first | second | extra datum |';
  const dom = new JSDOM();
  try {
    const response = await formatDocument({
      title: 'Overflow table',
      exchanges: [{ user: { role: 'user', parts: [{ type: 'text', text: original }] }, assistants: [] }],
    }, 'html', signal(), dom.window);
    assert.match(await response.text(), /<pre>\| A \| B \|\n\| --- \| --- \|\n\| first \| second \| extra datum \|<\/pre>/);
    assert.equal(plainText(original), original);
  } finally {
    dom.window.close();
  }
});
