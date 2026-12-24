// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { JSDOM } from 'jsdom';
import { collectImages } from '../src/export/images.ts';
import { exportConversation, packageFile } from '../src/export/pipeline.ts';
import { defaults, fileLimit, formats, imageCategories } from '../src/shared/model.ts';
import {
  assetId, chat, deferred, gif, image, json, multimodal, page, png, record, root, secondAssetId,
  session, signal, simulated, status,
} from './fixtures.mjs';

const firstAsset = '/backend-api/files/download/' + assetId;
const secondAsset = '/backend-api/files/download/' + secondAssetId;
const estuary = '/backend-api/estuary/content';
const absent = 'file_absent123';
const fixtureSigned = id => 'https://chatgpt.com' + estuary + '?id=' + id + '&sig=fixture-only';
const fixtureMetadata = id => json({ status: 'success', download_url: fixtureSigned(id) });
const imageResponse = (bytes, type) => new Response(bytes, { headers: { 'Content-Type': type } });
const options = { ...defaults, format: 'md', images: { uploaded: true, generated: true, referenced: true },
  range: { kind: 'custom', count: '1' } };

function run(route, options, records) {
  const { fetch, calls } = simulated((url, options) => url.pathname === root
    ? json(page(records, false, null, { title: 'Example title' })) : route(url, options));
  const updates = [];
  const promise = exportConversation({
    chat, options, fetch, signal: signal(), readAccount: () => null,
    checkSource() {}, report: progress => updates.push(progress),
  });
  return { promise, calls, updates };
}

test('disabled images make no asset requests and download a document with ordered omission markers', async () => {
  const { promise, calls, updates } = run(() => assert.fail('Image transport must stay idle'), defaults, [
    record('u', 'user', multimodal('before', image(assetId), 'after')),
    record('a', 'assistant', multimodal(image(secondAssetId))),
  ]);
  const { blob, info } = await promise;
  assert.equal(info.images, 0);
  assert.equal(info.name, 'Example title.txt');
  assert.equal(info.messages, 2);
  assert.equal(info.warnings.missing, 0);
  assert.equal(calls.filter(path => path.startsWith('/backend-api/files')).length, 0);
  assert.equal(updates.some(progress => progress.stage === 'images'), false);
  assert.match(await blob.text(),
    /before\n\n\[Image omitted — image export disabled\]\n\nafter\n\nChatGPT:\n\[Image omitted/);
});

test('production pipeline resolves only selected uploads and generated images, preserving bytes and ZIP references', async () => {
  const generated = { ...image(assetId), metadata: { generation: { gen_id: 'fixture-gen' } } };
  const { promise, calls, updates } = run((url, request) => {
    if (url.pathname === firstAsset || url.pathname === secondAsset) {
      assert.equal(url.searchParams.get('conversation_id'), chat.id);
      assert.equal(url.searchParams.get('inline'), 'false');
      return fixtureMetadata(url.pathname.split('/').at(-1));
    }
    if (url.pathname === estuary) {
      assert.equal(request.headers.get('Accept'), 'image/*, application/octet-stream');
      return url.searchParams.get('id') === assetId ? imageResponse(png, 'image/png')
        : imageResponse(gif, 'application/octet-stream');
    }
    if (url.pathname.endsWith(absent)) return status(404);
    assert.fail('Unexpected asset request');
  }, options, [
    record('old', 'user', multimodal(image('file_oldasset01'))),
    record('u', 'user', multimodal('before upload', image(secondAssetId, 'file-service'), 'after upload')),
    record('image', 'tool', multimodal(generated), {
      status: 'finished_successfully', channel: 'commentary', metadata: { image_gen_title: 'Generated image' },
    }),
    record('a', 'assistant', multimodal('repeated image', image(secondAssetId), image(absent), 'end')),
  ]);
  const { info, blob } = await promise;
  assert.equal(info.name, 'Example title-last-1.zip');
  assert.equal(info.exchanges, 1);
  assert.equal(info.images, 2);
  assert.deepEqual(info.warnings, { missing: 1, unsupported: 0, placement: 0, preview: 0 });
  assert.ok(!calls.join('\n').includes('file_oldasset01'));
  assert.equal(calls.filter(path => path.startsWith(secondAsset + '?')).length, 1);
  assert.deepEqual(updates.filter(value => value.stage === 'images').map(value => [value.done, value.total]),
    [[0, 3], [1, 3], [2, 3], [3, 3]]);
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.deepEqual(Object.keys(archive), ['Example title-last-1.md', 'images/image-001.gif', 'images/image-002.png']);
  assert.deepEqual(archive['images/image-001.gif'], gif);
  assert.deepEqual(archive['images/image-002.png'], png);
  const document = new TextDecoder().decode(archive['Example title-last-1.md']);
  assert.match(document, /before upload\n\n!\[Image\]\(images\/image-001.gif\)\n\nafter upload/);
  assert.match(document, /## ChatGPT\n\n!\[Image\]\(images\/image-002.png\)/);
  assert.equal(document.match(/images\/image-001.gif/g)?.length, 2);
  assert.match(document, /\[Image unavailable\]/);
  assert.doesNotMatch(document, /fixture-only|file_example|test-token|fixture-gen/);
});

test('unknown signed URLs and invalid binary files are unavailable, with direct output if all fail', async t => {
  const cases = [
    ['off-origin', () => json({ status: 'success', download_url: 'https://example.test' + estuary + '?id=' + assetId + '&sig=x' }), 0],
    ['wrong file', () => fixtureMetadata(secondAssetId), 0],
    ['wrong path', () => json({ status: 'success', download_url: 'https://chatgpt.com/unrelated?id=' + assetId + '&sig=x' }), 0],
    ['non-success response', () => json({ status: 'error', download_url: fixtureSigned(assetId) }), 0],
    ['SVG', () => imageResponse('<svg onload="run()"></svg>', 'image/svg+xml'), 1],
    ['HTML with image header', () => imageResponse('<html>Access denied</html>', 'image/png'), 1],
    ['image bytes with HTML header', () => imageResponse(png, 'text/html'), 1],
    ['empty image', () => imageResponse(null, 'image/png'), 1],
    ['oversized payload', () => new Response(png, {
      headers: { 'Content-Type': 'image/png', 'Content-Length': String(128 * 1024 * 1024) },
    }), 1],
  ];
  for (const [name, reply, binaryRequests] of cases) {
    await t.test(name, async () => {
      let binaryCount = 0;
      const { promise } = run(url => {
        if (url.pathname === firstAsset) return binaryRequests ? fixtureMetadata(assetId) : reply();
        if (url.pathname === estuary) {
          binaryCount++;
          return reply();
        }
        assert.fail('Must never fetch an unverified asset origin or path');
      }, options, [record('u', 'user', multimodal('complete text', image(assetId)))]);
      const { info, blob } = await promise;
      assert.equal(binaryCount, binaryRequests);
      assert.equal(info.name, 'Example title-last-1.md');
      assert.equal(info.warnings.missing, 1);
      assert.equal(info.images, 0);
      assert.match(await blob.text(), /complete text\n\n\[Image unavailable\]/);
    });
  }
});

test('bounded image concurrency does not change first-appearance paths or duplicate references', async () => {
  const thirdAsset = 'file_example03';
  const first = deferred();
  const second = deferred();
  const thirdStarted = deferred();
  const waiting = new Map([[assetId, first], [secondAssetId, second]]);
  const requested = [];
  let concurrent = 0;
  let most = 0;
  const conversation = { title: 'Examples', exchanges: [{
    user: { role: 'user', parts: [
      { type: 'asset', category: 'uploaded', id: assetId },
      { type: 'asset', category: 'uploaded', id: secondAssetId, boundary: true },
      { type: 'asset', category: 'uploaded', id: thirdAsset },
      { type: 'asset', category: 'uploaded', id: assetId },
      { type: 'asset', category: 'uploaded' },
    ] }, assistants: [],
  }] };
  const fetchImage = async id => {
    requested.push(id);
    most = Math.max(most, ++concurrent);
    if (id === thirdAsset) thirdStarted.resolve();
    try {
      return await (waiting.get(id)?.promise ?? new Blob([png], { type: 'image/png' }));
    } finally {
      concurrent--;
    }
  };
  const collecting = collectImages(conversation, options.images, fetchImage, () => assert.fail('No public fetch'),
    () => {}, signal(), () => {});
  assert.deepEqual(requested, [assetId, secondAssetId]);
  second.resolve(new Blob([gif], { type: 'image/gif' }));
  await thirdStarted.promise;
  first.resolve(new Blob([png], { type: 'image/png' }));
  const result = await collecting;
  assert.equal(most, 2);
  assert.deepEqual(result.files.map(file => file.path), ['images/image-001.png', 'images/image-002.gif', 'images/image-003.png']);
  assert.deepEqual(result.warnings, { unsupported: 0, missing: 1, placement: 1, preview: 0 });
  assert.deepEqual(result.conversation.exchanges[0].user.parts, [
    { type: 'image', path: 'images/image-001.png' },
    { type: 'image', path: 'images/image-002.gif' },
    { type: 'image', path: 'images/image-003.png' },
    { type: 'image', path: 'images/image-001.png' },
    { type: 'marker', reason: 'unavailable' },
  ]);
});

test('cancellation during retrieval of an image propagates to the active binary fetch', async () => {
  const controller = new AbortController();
  const entered = deferred();
  const { fetch } = simulated((url, request) => {
    if (url.pathname === root) return json(page([record('a', 'user', multimodal(image(assetId)))]));
    if (url.pathname === firstAsset) return fixtureMetadata(assetId);
    assert.equal(url.pathname, estuary);
    return new Promise((_, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      entered.resolve();
    });
  });
  const packaging = exportConversation({
    chat, options: { ...options, images: { ...defaults.images, uploaded: true } },
    fetch, signal: controller.signal, readAccount: () => null,
    checkSource() { controller.signal.throwIfAborted(); }, report() {},
  });
  await entered.promise;
  controller.abort();
  await assert.rejects(packaging, { name: 'AbortError' });
});

test('archive limits, unsafe paths and in-progress cancellation fail without a partial file', async () => {
  const document = new Blob(['valid content'], { type: 'text/plain' });
  const image = new Blob([png], { type: 'image/png' });
  assert.equal(await packageFile(document, 'Example.txt', [], signal()), document);
  await assert.rejects(packageFile(document, 'Example.txt', [{ path: '../image.png', blob: image }], signal()),
    { code: 'file' });
  await assert.rejects(packageFile(document, '../Example.txt', [], signal()), { code: 'file' });
  await assert.rejects(packageFile(document, 'Example.txt', [
    { path: 'images/image-001.png', blob: image }, { path: 'images/image-001.png', blob: image },
  ], signal()), { code: 'file' });
  await assert.rejects(packageFile(document, 'Example.txt',
    Array(65_535).fill({ path: 'images/image-001.png', blob: image }), signal()), { code: 'size' });
  const chunk = new Blob([new Uint8Array(1024 * 1024)]);
  const overLimit = new Blob(Array(fileLimit / chunk.size + 1).fill(chunk));
  await assert.rejects(packageFile(overLimit, 'Example.txt', [], signal()), { code: 'size' });

  const controller = new AbortController();
  const archive = packageFile(new Blob(['example\n'.repeat(200_000)]), 'Example.txt',
    [{ path: 'images/image-001.png', blob: image }], controller.signal);
  setTimeout(() => controller.abort(), 0);
  await assert.rejects(archive, { name: 'AbortError' });
});

const publicHost = 'https://images.example.com';
function mixedExport(records, options, route, htmlWindow) {
  const native = simulated((url, request) => {
    if (url.pathname === root) return json(page(records));
    return route(url, request);
  });
  const requests = [];
  const stages = [];
  const promise = exportConversation({
    chat, options, htmlWindow, signal: signal(), readAccount: () => 'fixture-account', checkSource() {},
    wait: async () => {},
    async fetch(url, request) {
      requests.push(url.href);
      if (url.origin === 'https://chatgpt.com') return native.fetch(url, request);
      assert.equal(request.credentials, 'omit');
      assert.equal(request.mode, 'cors');
      assert.equal(request.targetAddressSpace, 'public');
      assert.equal(request.referrerPolicy, 'no-referrer');
      assert.equal(request.redirect, 'manual');
      assert.equal(new Headers(request.headers).has('Authorization'), false);
      assert.equal(new Headers(request.headers).has('chatgpt-account-id'), false);
      return route(url, request);
    },
    report: progress => stages.push(progress),
  });
  return { promise, requests, stages };
}

test('all eight selections fetch and package only visible images of the chosen categories and range', async t => {
  const records = [
    record('old', 'user', multimodal(image('file_outside123'))),
    record('u', 'user', multimodal('before upload', image(assetId), 'after upload')),
    record('generated-result', 'tool',
      multimodal({ ...image(secondAssetId), metadata: { generation: { gen_id: 'fixture' } } }), {
        status: 'finished_successfully', channel: 'commentary', metadata: { image_gen_title: 'Image created' },
      }),
    record('a', 'assistant', 'Before ![Caption](' + publicHost + '/reference.gif) after.'),
  ];
  for (let mask = 0; mask < 8; mask++) {
    const [uploaded, generated, referenced] = imageCategories.map((_, index) => Boolean(mask & (1 << index)));
    const images = { uploaded, generated, referenced };
    await t.test(imageCategories.filter(category => images[category]).join(', ') || 'none selected', async () => {
      const { promise, requests, stages } = mixedExport(records, { ...options, images, format: 'json' }, url => {
        if (url.pathname === firstAsset) return fixtureMetadata(assetId);
        if (url.pathname === secondAsset) return fixtureMetadata(secondAssetId);
        if (url.pathname === estuary) return imageResponse(png, 'image/png');
        if (url.pathname === '/reference.gif') return imageResponse(gif, 'image/gif');
        assert.fail('Unexpected image request');
      });
      const { info, blob } = await promise;
      const selected = [uploaded, generated, referenced].filter(Boolean).length;
      const name = 'ChatGPT-last-1.json';
      assert.equal(info.images, selected);
      assert.deepEqual(info.warnings, { unsupported: 0, missing: 0, placement: 0, preview: 0 });
      assert.equal(info.name, selected ? 'ChatGPT-last-1.zip' : name);
      assert.doesNotMatch(requests.join('\n'), /file_outside123/);
      const assetRequests = requests.map(url => new URL(url)).filter(url => ![root, session].includes(url.pathname));
      assert.deepEqual(assetRequests.map(url => url.pathname).sort(), [
        ...(uploaded ? [firstAsset, estuary] : []), ...(generated ? [secondAsset, estuary] : []),
        ...(referenced ? ['/reference.gif'] : []),
      ].sort());
      assert.deepEqual(assetRequests.filter(url => url.pathname === estuary).map(url => url.searchParams.get('id')).sort(),
        [...(uploaded ? [assetId] : []), ...(generated ? [secondAssetId] : [])].sort());
      assert.deepEqual(stages.filter(stage => stage.stage === 'images').map(({ done, total }) => [done, total]),
        selected ? Array.from({ length: selected + 1 }, (_, done) => [done, selected]) : []);
      const archive = selected ? unzipSync(new Uint8Array(await blob.arrayBuffer())) : undefined;
      const { exchanges: [{ user, assistants }] } = JSON.parse(archive ? new TextDecoder().decode(archive[name]) : await blob.text());
      assert.equal(user.parts[0].text, 'before upload');
      assert.equal(user.parts.at(-1).text, 'after upload');
      const parts = [...user.parts, ...assistants.flatMap(message => message.parts)];
      const imageParts = parts.filter(part => ['image', 'marker'].includes(part.type));
      assert.equal(imageParts.length, 3);
      let saved = 0;
      for (const [index, category] of imageCategories.entries()) {
        const part = imageParts[index];
        if (images[category]) {
          const path = 'images/image-00' + ++saved + (category === 'referenced' ? '.gif' : '.png');
          assert.deepEqual(part, { type: 'image', path });
          assert.deepEqual(archive[path], category === 'referenced' ? gif : png);
        } else {
          assert.deepEqual(part, { type: 'marker', reason: 'omitted',
            ...(selected ? { description: 'Image omitted — image category not selected' } : {}) });
        }
      }
      assert.ok(parts.some(part => part.text?.includes('Caption')));
      assert.ok(parts.some(part => part.text?.includes(' after.')));
      if (archive) assert.equal(Object.keys(archive).length, selected + 1);
    });
  }
});

test('enabled categories without candidates skip collection and preserve omission anchors in every format', async () => {
  const { window } = new JSDOM('');
  try {
    for (const format of formats) {
      const { promise, requests, stages } = mixedExport([
        record('u', 'user', 'Question'),
        record('a', 'assistant', '- Before ![Oak](' + publicHost + '/oak.png) after.'),
      ], { ...options, format, images: { ...defaults.images, uploaded: true } },
      () => assert.fail('Unselected reference requested'), window);
      const { info, blob } = await promise;
      assert.equal(info.name, 'ChatGPT-last-1.' + format);
      assert.equal(info.warnings.missing, 0);
      assert.equal(stages.some(stage => stage.stage === 'images'), false);
      assert.ok(requests.every(url => [root, session].includes(new URL(url).pathname)));
      let content = await blob.text();
      if (format === 'json') {
        content = JSON.parse(content).exchanges[0].assistants[0].parts
          .map(part => part.text ?? '[' + part.description + ']').join('');
      } else if (format === 'html') {
        content = new window.DOMParser().parseFromString(content, 'text/html').querySelector('li').textContent;
      }
      assert.match(content, /Before .*Image omitted — image category not selected.*Oak.*after\./);
      assert.match(content, /https:\/\/images\.example\.com\/oak\.png/);
      assert.doesNotMatch(content, /images\/image-/);
    }
  } finally {
    window.close();
  }
});

test('shared file identities never borrow unchecked fallbacks or render unchecked occurrences as saved', async () => {
  const conversation = { title: 'Examples', exchanges: [{
    user: { role: 'user', parts: [
      { type: 'asset', category: 'uploaded', id: assetId },
      { type: 'asset', category: 'uploaded', caption: 'Missing locator' },
    ] },
    assistants: [{ role: 'assistant', parts: [
      { type: 'asset', category: 'generated', id: assetId, boundary: true,
        rendition: publicHost + '/rendition.png', preview: publicHost + '/preview.png', caption: 'Generated duplicate' },
      { type: 'marker', reason: 'unsupported' },
    ] }],
  }] };
  for (const [generated, success] of [[false, true], [false, false], [true, false]]) {
    const requests = [];
    const progress = [];
    const result = await collectImages(conversation, { generated, uploaded: true, referenced: false }, async id => {
      requests.push(id);
      if (!success) throw new TypeError('Unavailable');
      return new Blob([png], { type: 'image/png' });
    }, async url => {
      requests.push(url);
      return new Blob([gif], { type: 'image/gif' });
    }, () => {}, signal(), (done, total) => progress.push([done, total]));
    assert.deepEqual(requests, [assetId, ...(generated ? [publicHost + '/rendition.png'] : [])]);
    assert.deepEqual(progress, [[1, 2], [2, 2]]);
    assert.equal(result.files.length, Number(success || generated));
    assert.deepEqual(result.warnings, {
      unsupported: 1, missing: !success && !generated ? 2 : 1, placement: Number(generated), preview: Number(generated),
    });
    const { user, assistants: [assistant] } = result.conversation.exchanges[0];
    assert.equal(user.parts[0].type, (success || generated) ? 'image' : 'marker');
    assert.equal(user.parts[2].text, ' (Missing locator)');
    assert.deepEqual(assistant.parts[0], generated ? user.parts[0]
      : { type: 'marker', reason: 'omitted', description: 'Image omitted — image category not selected' });
    assert.equal(assistant.parts[1].text, ' (Generated duplicate)');
  }
});

test('a retry for a selected image leaves progress totals unchanged', async () => {
  const { promise, requests, stages } = mixedExport([
    record('u', 'user', multimodal(image(assetId))),
    record('a', 'assistant', '![Image](' + publicHost + '/retry.gif)'),
  ], { ...options, images: { ...defaults.images, referenced: true } }, url => {
    if (url.pathname !== '/retry.gif') assert.fail('Unselected image requested');
    return requests.filter(request => request === url.href).length === 1 ? status(503) : imageResponse(gif, 'image/gif');
  });
  const { info } = await promise;
  assert.equal(info.images, 1);
  assert.equal(info.warnings.missing, 0);
  assert.equal(requests.filter(url => url.endsWith('/retry.gif')).length, 2);
  assert.ok(requests.every(url => !url.includes(assetId)));
  const progress = stages.filter(stage => stage.stage === 'images');
  assert.ok(progress.some(({ request }) => request?.status === 503));
  assert.deepEqual(progress.map(({ done, total }) => [done, total]),
    [[0, 1], ...progress.slice(1, -1).map(() => [0, 1]), [1, 1]]);
});

test('selected uploads, generated results and anchored galleries share one collector and archive', async () => {
  const marker = '\uE200image_group\uE202turn0image0\uE201';
  const answer = 'Before ' + marker + ' after.';
  const inline = '![Oak](' + publicHost + '/oak.png?sig=temporary)';
  const fallback = 'file_generated2';
  const records = [
    record('old', 'user', 'old'),
    record('old-reply', 'assistant', '![Earlier](' + publicHost + '/outside-range.png)'),
    record('u', 'user', multimodal('upload ![Authored sample](' + publicHost + '/user-syntax.png)', image(assetId))),
    record('tool-result', 'tool', multimodal({ ...image(fallback), metadata: { generation: { gen_id: 'fixture' } } }), {
      status: 'finished_successfully', channel: 'commentary', metadata: { image_gen_title: 'Image created' },
    }),
    record('a', 'assistant', answer + '\n\n-' + ' See ' + inline + ' and done.', {
      metadata: { content_references: [{
        type: 'image_group', matched_text: marker, start_idx: 7, end_idx: 7 + marker.length,
        images: [
          { image_result: { title: 'Full image', content_url: publicHost + '/oak.png?sig=temporary',
            thumbnail_url: publicHost + '/unneeded.png' } },
          { image_result: { title: 'Preview example', content_url: publicHost + '/denied.png',
            thumbnail_url: publicHost + '/visible-preview.gif', url: 'https://example.com/source?token=private' } },
        ],
      }] },
    }),
  ];
  let inFlight = 0;
  let maximum = 0;
  const { promise, requests, stages } = mixedExport(records, options, async url => {
    maximum = Math.max(maximum, ++inFlight);
    try {
      await new Promise(resolve => setImmediate(resolve));
      if (url.pathname.startsWith('/backend-api/files/download/')) return fixtureMetadata(url.pathname.split('/').at(-1));
      if (url.pathname === estuary || url.pathname === '/oak.png') return imageResponse(png, 'image/png');
      if (url.pathname === '/denied.png') return status(403);
      if (url.pathname === '/visible-preview.gif') return imageResponse(gif, 'image/gif');
      assert.fail('Unexpected image request');
    } finally {
      inFlight--;
    }
  });
  const { info, blob } = await promise;
  assert.equal(maximum, 2);
  assert.equal(info.images, 4);
  assert.deepEqual(info.warnings, { missing: 0, unsupported: 0, placement: 0, preview: 1 });
  assert.equal(requests.filter(url => url.includes('/oak.png')).length, 1);
  assert.doesNotMatch(requests.join('\n'), /outside-range|user-syntax|unneeded\.png|example\.com\/source/);
  assert.deepEqual(stages.filter(state => state.stage === 'images').map(state => state.done), [0, 1, 2, 3, 4]);
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.deepEqual(archive['images/image-004.gif'], gif);
  const document = new TextDecoder().decode(archive['ChatGPT-last-1.md']);
  assert.match(document, /Before !\[Image\]\(images\/image-003.png\).*Full image.*!\[Image\]\(images\/image-004.gif\).*Preview example.*after\./);
  assert.match(document, /- See !\[Image\]\(images\/image-003.png\).*Oak.*and done\./);
  assert.doesNotMatch(document, /sig=|token=|image_group|fixture-account/);
});

test('public redirects, local destinations and blocked responses stay unavailable without losing text', async () => {
  const sources = [
    'https://127.1/local.png', 'https://[::1]/local.png', 'https://server.local/secret.png',
    'https://user:pass@images.example.com/auth.png', 'http://images.example.com/insecure.png',
    publicHost + '/redirect.png', publicHost + '/cors.png',
  ];
  const message = sources.map((src, n) => 'item ' + n + ' ![label](' + src + ') remains').join('\n\n');
  const records = [record('u', 'user', 'Question'), record('a', 'assistant', message)];
  const { promise, requests } = mixedExport(records, options, url => {
    if (url.pathname === '/redirect.png') return Response.redirect('https://127.0.0.1/sensitive', 302);
    if (url.pathname === '/cors.png') throw new TypeError('Browser denied cross-origin access');
    assert.fail('Unexpected public image request');
  });
  const { info, blob } = await promise;
  assert.equal(info.images, 0);
  assert.equal(info.warnings.missing, 7);
  assert.ok(info.name.endsWith('.md'));
  const output = await blob.text();
  assert.equal(output.match(/\[Image unavailable\]/g)?.length, 7);
  assert.equal(output.match(/remains/g)?.length, 7);
  assert.doesNotMatch(output, /user:pass|127\.1|server\.local/);
  assert.equal(requests.filter(url => url.startsWith(publicHost)).length, 2);
  assert.doesNotMatch(requests.join('\n'), /sensitive|server\.local|insecure\.png/);

  const disabled = mixedExport(records, { ...options, images: defaults.images }, () => assert.fail('Images disabled'));
  const disabledResult = await disabled.promise;
  assert.equal((await disabledResult.blob.text()).match(/\[Image omitted — image export disabled\]/g)?.length, 7);
  assert.equal(disabled.stages.some(stage => stage.stage === 'images'), false);
});

test('image placement warning counts only selected boundary references', async () => {
  const records = [
    record('u', 'user', 'Question'),
    record('a', 'assistant', 'Visible answer', { metadata: { content_references: [
      { type: 'image_v2', images: [{ title: 'Associated gallery', content_url: publicHost + '/image.png' }] },
      { type: 'image_group', prompt_text: 'a search query alone' },
    ] } }),
  ];
  const disabled = await mixedExport(records, { ...options, images: defaults.images },
    () => assert.fail('Image export is disabled')).promise;
  assert.deepEqual(disabled.info.warnings, { missing: 0, unsupported: 0, placement: 0, preview: 0 });
  assert.match(await disabled.blob.text(), /Visible answer\n\n\[Image omitted — image export disabled\].*Associated gallery/);
  const unavailable = await mixedExport(records, options, () => status(403)).promise;
  assert.deepEqual(unavailable.info.warnings, { missing: 1, unsupported: 0, placement: 1, preview: 0 });
  assert.match(await unavailable.blob.text(), /Visible answer\n\n\[Image unavailable\].*Associated gallery/);
});

test('saved interactive galleries use only resolved widgets associated with their visible fallback markers', async () => {
  // Saved-response shape from the sanitized interactive-image-groups fixture.
  const group = query => '\uE200image_group\uE202' + JSON.stringify({ query: [query], layout: 'carousel' }) + '\uE201';
  const widget = (query, path, loading = false) => ({ componentName: 'AsyncImage', status: 'resolved',
    state: { is_loading: loading, images: [{ image_search_query: query, title: query,
      content_url: publicHost + path, thumbnail_url: publicHost + '/thumb.gif' }] },
  });
  const records = [
    record('u', 'user', 'Where should I go?'),
    record('a', 'assistant', '<card>Render interactive app</card>', { metadata: {
      model_dil_v2: {
        fallbackMarkdown: 'First ' + group('Museum') + ' then ' + group('Park') + ' end.',
        appData: { opGenui: { componentResults: {
          component_0: widget('Park', '/park.gif'), component_1: widget('Museum', '/museum.png'),
          component_2: widget('Unrelated', '/unrelated.png'), component_3: widget('Museum', '/pending.png', true),
        } } },
      },
    } }),
  ];
  const { promise, requests } = mixedExport(records, options, url => url.pathname === '/park.gif'
    ? imageResponse(gif, 'image/gif') : imageResponse(png, 'image/png'));
  const { blob, info } = await promise;
  assert.equal(info.images, 2);
  assert.doesNotMatch(requests.join('\n'), /unrelated|pending|thumb/);
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.match(new TextDecoder().decode(archive['ChatGPT-last-1.md']),
    /First !\[Image\]\(images\/image-001.png\).*Museum.*then !\[Image\]\(images\/image-002.gif\).*Park.*end\./);
});

test('image delivery tries the original, then the available full rendition before a preview', async () => {
  const marker = '\uE200image_group\uE202turn0image0\uE201';
  const records = [record('a', 'assistant', marker, { metadata: { content_references: [{
    type: 'image_group', matched_text: marker, start_idx: 0, end_idx: marker.length,
    images: [{ image_result: { title: 'Example image', original_content_url: publicHost + '/original.png',
      content_url: publicHost + '/available.png', thumbnail_url: publicHost + '/preview.gif' } }],
  }] } })];
  const { promise, requests } = mixedExport(records, { ...options, range: { kind: 'all' } }, url => {
    if (url.pathname === '/original.png') throw new TypeError('Browser rejected public original');
    return imageResponse(png, 'image/png');
  });
  const { info, blob } = await promise;
  assert.equal(info.images, 1);
  assert.equal(info.warnings.preview, 1);
  assert.deepEqual(requests.filter(url => url.startsWith(publicHost)),
    [publicHost + '/original.png', publicHost + '/available.png']);
  assert.deepEqual(unzipSync(new Uint8Array(await blob.arrayBuffer()))['images/image-001.png'], png);
});

test('cancelling the export aborts a pending public image without attempting a preview', async () => {
  const controller = new AbortController();
  const entered = deferred();
  const marker = '\uE200image_group\uE202turn0image0\uE201';
  const { fetch } = simulated(() => json(page([
    record('a', 'assistant', marker, { metadata: { content_references: [{
      type: 'image_group', matched_text: marker, start_idx: 0, end_idx: marker.length,
      images: [{ image_result: { content_url: publicHost + '/image.png', thumbnail_url: publicHost + '/preview.gif' } }],
    }] } }),
  ])));
  const requested = [];
  const promise = exportConversation({
    chat, options: { ...options, range: { kind: 'all' }, images: { ...defaults.images, referenced: true } },
    signal: controller.signal, readAccount: () => null,
    checkSource() {}, report() {},
    fetch(url, request) {
      if (url.origin === 'https://chatgpt.com') return fetch(url, request);
      requested.push(url.pathname);
      assert.equal(url.pathname, '/image.png');
      return new Promise((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
        entered.resolve();
      });
    },
  });
  await entered.promise;
  controller.abort();
  await assert.rejects(promise, { name: 'AbortError' });
  assert.deepEqual(requested, ['/image.png']);
});
