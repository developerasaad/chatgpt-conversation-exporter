// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { collectImages } from '../src/images.ts';
import { exportConversation, packageFile } from '../src/export.ts';
import { defaults, fileLimit } from '../src/model.ts';
import {
  assetId, chat, deferred, gif, image, json, multimodal, page, png, record, root, secondAssetId,
  signal, simulated, status,
} from './fixtures.mjs';

const firstAsset = '/backend-api/files/download/' + assetId;
const secondAsset = '/backend-api/files/download/' + secondAssetId;
const estuary = '/backend-api/estuary/content';
const absent = 'file_absent123';
const fixtureSigned = id => 'https://chatgpt.com' + estuary + '?id=' + id + '&sig=fixture-only';
const fixtureMetadata = id => json({ status: 'success', download_url: fixtureSigned(id) });
const imageResponse = (bytes, type) => new Response(bytes, { headers: { 'Content-Type': type } });
const options = { ...defaults, format: 'md', images: true, range: { kind: 'custom', count: '1' } };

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
    record('image', 'tool', multimodal(generated)),
    record('a', 'assistant', multimodal('repeated image', image(secondAssetId), image(absent), 'end')),
  ]);
  const { info, blob } = await promise;
  assert.equal(info.name, 'Example title-last-1.zip');
  assert.equal(info.exchanges, 1);
  assert.equal(info.images, 2);
  assert.deepEqual(info.warnings, { missing: 1, unsupported: 0, placement: 0 });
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
      { type: 'asset', id: assetId },
      { type: 'asset', id: secondAssetId, boundary: true },
      { type: 'asset', id: thirdAsset },
      { type: 'asset', id: assetId },
      { type: 'asset' },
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
  const collecting = collectImages(conversation, true, fetchImage, () => {}, signal(), () => {});
  assert.deepEqual(requested, [assetId, secondAssetId]);
  second.resolve(new Blob([gif], { type: 'image/gif' }));
  await thirdStarted.promise;
  first.resolve(new Blob([png], { type: 'image/png' }));
  const result = await collecting;
  assert.equal(most, 2);
  assert.deepEqual(result.files.map(file => file.path), ['images/image-001.png', 'images/image-002.gif', 'images/image-003.png']);
  assert.deepEqual(result.warnings, { unsupported: 0, missing: 1, placement: 1 });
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
    chat, options, fetch, signal: controller.signal, readAccount: () => null,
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
