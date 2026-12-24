// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unzipSync, zipSync } from 'fflate';
import { JSDOM } from 'jsdom';
import { collectFiles } from '../src/export/files.ts';
import { exportConversation, packageFile } from '../src/export/pipeline.ts';
import { defaults, ExportError, fileLimit, formats, fileCategories } from '../src/shared/model.ts';
import {
  assetId, chat, deferred, estuary, gif, image, json, multimodal, page, png, record, root,
  sandboxMetadata, sandboxRoute, secondAssetId, session, signal, simulated, status,
} from './fixtures.mjs';

const firstAsset = '/backend-api/files/download/' + assetId;
const secondAsset = '/backend-api/files/download/' + secondAssetId;
const absent = 'file_absent123';
const fixtureSigned = id => 'https://chatgpt.com' + estuary + '?id=' + id + '&sig=fixture-only';
const fixtureMetadata = id => json({ status: 'success', download_url: fixtureSigned(id) });
const imageResponse = (bytes, type) => new Response(bytes, { headers: { 'Content-Type': type } });
const noWarnings = { missing: 0, unsupported: 0, placement: 0, oversized: 0, preview: 0, rendition: 0 };
const options = { ...defaults, format: 'md', files: { attachments: true, created: true, web: true },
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
  assert.equal(info.files, 0);
  assert.equal(info.name, 'Example title.txt');
  assert.equal(info.messages, 2);
  assert.equal(info.warnings.missing, 0);
  assert.equal(calls.filter(path => path.startsWith('/backend-api/files')).length, 0);
  assert.equal(updates.some(progress => progress.stage === 'files'), false);
  assert.match(await blob.text(),
    /before\n\n\[Attachment omitted \(file export disabled\)\]\n\nafter\n\nChatGPT:\n\[Generated image omitted/);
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
      assert.equal(request.headers.get('Accept'), '*/*');
      return url.searchParams.get('id') === assetId ? imageResponse(png, 'image/png')
        : imageResponse(gif, 'application/octet-stream');
    }
    if (url.pathname.endsWith(absent)) return status(404);
    assert.fail('Unexpected asset request');
  }, options, [
    record('old', 'user', multimodal(image('file_oldasset01'))),
    record('u', 'user', multimodal('before upload', image(secondAssetId, 'file-service'), 'after upload'), {
      metadata: { attachments: [{ id: secondAssetId, name: 'Photo.gif' }] },
    }),
    record('image', 'tool', multimodal(generated), {
      status: 'finished_successfully', channel: 'commentary', metadata: { image_gen_title: 'Generated image' },
    }),
    record('a', 'assistant', multimodal('repeated image', image(secondAssetId), image(absent), 'end')),
  ]);
  const { info, blob } = await promise;
  assert.equal(info.name, 'Example title-last-1.zip');
  assert.equal(info.exchanges, 1);
  assert.equal(info.files, 3);
  assert.deepEqual(info.warnings, { ...noWarnings, missing: 1 });
  assert.ok(!calls.join('\n').includes('file_oldasset01'));
  assert.equal(calls.filter(path => path.startsWith(secondAsset + '?')).length, 2);
  assert.deepEqual(updates.filter(value => value.stage === 'files').map(value => [value.done, value.total]),
    [[0, 4], [1, 4], [2, 4], [3, 4], [4, 4]]);
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.deepEqual(Object.keys(archive), ['Example title-last-1.md', 'files/attachments/Photo.gif',
    'files/created/image-001.png', 'files/created/image-002.gif']);
  assert.deepEqual(archive['files/attachments/Photo.gif'], gif);
  assert.deepEqual(archive['files/created/image-001.png'], png);
  assert.deepEqual(archive['files/created/image-002.gif'], gif);
  const document = new TextDecoder().decode(archive['Example title-last-1.md']);
  assert.match(document, /before upload\n\n!\[Photo.gif\]\(files\/attachments\/Photo.gif\)\n\nafter upload/);
  assert.match(document, /## ChatGPT\n\n!\[Image\]\(files\/created\/image-001.png\)/);
  assert.match(document, /repeated image\n\n!\[Image\]\(files\/created\/image-002.gif\)/);
  assert.match(document, /\[Generated image unavailable\]/);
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
      }, options, [record('u', 'user', 'Question'), record('a', 'assistant', multimodal('complete text', image(assetId)))]);
      const { info, blob } = await promise;
      assert.equal(binaryCount, binaryRequests);
      assert.equal(info.name, 'Example title-last-1.md');
      assert.equal(info.warnings.missing, 1);
      assert.equal(info.files, 0);
      const oversized = name === 'oversized payload';
      assert.equal(info.warnings.oversized, Number(oversized));
      assert.ok((await blob.text()).includes('complete text\n\n[Generated image unavailable' +
        (oversized ? ' (exceeds 64 MiB)' : '') + ']'));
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
      { type: 'candidate', category: 'attachments', kind: 'download', locator: { kind: 'native', id: assetId }},
      { type: 'candidate', category: 'attachments', kind: 'download', locator: { kind: 'native', id: secondAssetId }, boundary: true },
      { type: 'candidate', category: 'attachments', kind: 'download', locator: { kind: 'native', id: thirdAsset }},
      { type: 'candidate', category: 'attachments', kind: 'download', locator: { kind: 'native', id: assetId }},
      { type: 'candidate', category: 'attachments', kind: 'download' },
    ] }, assistants: [],
  }] };
  async function nativeFile({ locator: { id } }, size) {
    requested.push(id);
    most = Math.max(most, ++concurrent);
    if (id === thirdAsset) thirdStarted.resolve();
    try {
      const blob = await (waiting.get(id)?.promise ?? new Blob([png], { type: 'image/png' }));
      size(blob.size);
      return blob;
    } finally {
      concurrent--;
    }
  }
  const collecting = collectFiles(conversation, options.files,
    { nativeFile, publicImage: () => assert.fail('No public fetch'), check() {} }, signal(), () => {});
  assert.deepEqual(requested, [assetId, secondAssetId]);
  second.resolve(new Blob([gif], { type: 'image/gif' }));
  await thirdStarted.promise;
  first.resolve(new Blob([png], { type: 'image/png' }));
  const result = await collecting;
  assert.equal(most, 2);
  const names = ['attachment-001.png', 'attachment-002.gif', 'attachment-003.png'];
  assert.deepEqual(result.files.map(file => file.path), names.map(name => 'files/attachments/' + name));
  assert.deepEqual(result.warnings, { ...noWarnings, missing: 1, placement: 1 });
  const [user] = result.conversation.exchanges.map(exchange => exchange.user);
  assert.deepEqual(user.parts, [
    ...[0, 1, 2, 0].map(index => ({ type: 'file', category: 'attachments', name: names[index],
      path: 'files/attachments/' + names[index], mediaType: index === 1 ? 'image/gif' : 'image/png', presentation: 'image' })),
    { type: 'marker', reason: 'unavailable', description: 'Attachment unavailable' },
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
    chat, options: { ...options, files: { ...defaults.files, attachments: true } },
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
  await assert.rejects(packageFile(document, 'Example.txt', [{ category: 'created', path: '../image.png', blob: image, presentation: 'image' }], signal()),
    { code: 'file' });
  await assert.rejects(packageFile(document, '../Example.txt', [], signal()), { code: 'file' });
  await assert.rejects(packageFile(document, 'Example.txt', [
    { category: 'created', path: 'files/created/image-001.png', blob: image, presentation: 'image' }, { category: 'created', path: 'files/created/image-001.png', blob: image, presentation: 'image' },
  ], signal()), { code: 'file' });
  await assert.rejects(packageFile(document, 'Example.txt',
    Array(65_535).fill({ category: 'created', path: 'files/created/image-001.png', blob: image, presentation: 'image' }), signal()), { code: 'size' });
  const chunk = new Blob([new Uint8Array(1024 * 1024)]);
  const overLimit = new Blob(Array(fileLimit / chunk.size + 1).fill(chunk));
  await assert.rejects(packageFile(overLimit, 'Example.txt', [], signal()), { code: 'size' });

  const controller = new AbortController();
  const archive = packageFile(new Blob(['example\n'.repeat(200_000)]), 'Example.txt',
    [{ category: 'created', path: 'files/created/image-001.png', blob: image, presentation: 'image' }], controller.signal);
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

test('all eight selections fetch and package only visible files of the chosen categories and range', async t => {
  const createdId = 'file_created01';
  const original = new TextEncoder().encode('A created file.');
  const records = [
    record('old', 'user', multimodal(image('file_outside123'))),
    record('old-answer', 'assistant', '[Old output](sandbox:/mnt/data/Outside.txt)'),
    record('u', 'user', multimodal('before upload', image(assetId), 'after upload')),
    record('generated-result', 'tool',
      multimodal({ ...image(secondAssetId), metadata: { generation: { gen_id: 'fixture' } } }), {
        status: 'finished_successfully', channel: 'commentary', metadata: { image_gen_title: 'Image created' },
      }),
    record('a', 'assistant', 'Before ![Caption](' + publicHost + '/reference.gif) after.\n\n' +
      '[Plan.txt](sandbox:/mnt/data/Plan.txt)'),
  ];
  for (let mask = 0; mask < 8; mask++) {
    const [attachments, created, web] = fileCategories.map((_, index) => Boolean(mask & (1 << index)));
    const files = { attachments, created, web };
    await t.test(fileCategories.filter(category => files[category]).join(', ') || 'none selected', async () => {
      const { promise, requests, stages } = mixedExport(records, { ...options, files, format: 'json' }, url => {
        if (url.pathname === firstAsset) return fixtureMetadata(assetId);
        if (url.pathname === secondAsset) return fixtureMetadata(secondAssetId);
        if (url.pathname === sandboxRoute) {
          assert.equal(url.searchParams.get('message_id'), 'a');
          assert.equal(url.searchParams.get('sandbox_path'), '/mnt/data/Plan.txt');
          return sandboxMetadata(createdId, { file_size_bytes: original.length });
        }
        if (url.pathname === estuary) return url.searchParams.get('id') === createdId
          ? imageResponse(original, 'text/plain') : imageResponse(png, 'image/png');
        if (url.pathname === '/reference.gif') return imageResponse(gif, 'image/gif');
        assert.fail('Unexpected image request');
      });
      const { info, blob } = await promise;
      const selected = [attachments, created, web].filter(Boolean).length + Number(created);
      const name = 'ChatGPT-last-1.json';
      assert.equal(info.files, selected);
      assert.deepEqual(info.warnings, noWarnings);
      assert.equal(info.name, selected ? 'ChatGPT-last-1.zip' : name);
      assert.doesNotMatch(requests.join('\n'), /file_outside123|Outside\.txt/);
      const assetRequests = requests.map(url => new URL(url)).filter(url => ![root, session].includes(url.pathname));
      assert.deepEqual(assetRequests.map(url => url.pathname).sort(), [
        ...(attachments ? [firstAsset, estuary] : []), ...(created ? [secondAsset, estuary, sandboxRoute, estuary] : []),
        ...(web ? ['/reference.gif'] : []),
      ].sort());
      assert.deepEqual(assetRequests.filter(url => url.pathname === estuary).map(url => url.searchParams.get('id')).sort(),
        [...(attachments ? [assetId] : []), ...(created ? [secondAssetId, createdId] : [])].sort());
      assert.deepEqual(stages.filter(stage => stage.stage === 'files').map(({ done, total }) => [done, total]),
        selected ? Array.from({ length: selected + 1 }, (_, done) => [done, selected]) : []);
      const archive = selected ? unzipSync(new Uint8Array(await blob.arrayBuffer())) : undefined;
      const { exchanges: [{ user, assistants }] } = JSON.parse(archive ? new TextDecoder().decode(archive[name]) : await blob.text());
      assert.equal(user.parts[0].text, 'before upload');
      assert.equal(user.parts.at(-1).text, 'after upload');
      const parts = [...user.parts, ...assistants.flatMap(message => message.parts)];
      const fileParts = parts.filter(part => ['file', 'marker'].includes(part.type));
      assert.equal(fileParts.length, 4);
      const labels = ['Attachment', 'Generated image', 'Web image'];
      for (const [index, category] of fileCategories.entries()) {
        const part = fileParts[index];
        if (files[category]) {
          const extension = category === 'web' ? 'gif' : 'png';
          const name = category === 'attachments' ? 'attachment-001.png' : 'Image';
          const path = 'files/' + category + '/' + (category === 'attachments' ? name : 'image-001.' + extension);
          assert.deepEqual(part, { type: 'file', category, path, name, mediaType: 'image/' + extension, presentation: 'image' });
          assert.deepEqual(archive[path], category === 'web' ? gif : png);
        } else {
          assert.deepEqual(part, { type: 'marker', reason: 'omitted',
            description: labels[index] + (selected ? ' omitted (category not selected)' : ' omitted (file export disabled)') });
        }
      }
      const document = fileParts[3];
      if (created) {
        assert.deepEqual(document, { type: 'file', category: 'created', name: 'Plan.txt',
          path: 'files/created/Plan.txt', mediaType: 'text/plain', presentation: 'link' });
        assert.deepEqual(archive[document.path], original);
      } else {
        assert.deepEqual(document, { type: 'marker', reason: 'omitted', description: 'Created file “Plan.txt”' +
          (selected ? ' omitted (category not selected)' : ' omitted (file export disabled)') });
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
      ], { ...options, format, files: { ...defaults.files, attachments: true } },
      () => assert.fail('Unselected reference requested'), window);
      const { info, blob } = await promise;
      assert.equal(info.name, 'ChatGPT-last-1.' + format);
      assert.equal(info.warnings.missing, 0);
      assert.equal(stages.some(stage => stage.stage === 'files'), false);
      assert.ok(requests.every(url => [root, session].includes(new URL(url).pathname)));
      let content = await blob.text();
      if (format === 'json') {
        content = JSON.parse(content).exchanges[0].assistants[0].parts
          .map(part => part.text ?? '[' + part.description + ']').join('');
      } else if (format === 'html') {
        content = new window.DOMParser().parseFromString(content, 'text/html').querySelector('li').textContent;
      }
      assert.match(content, /Before .*Web image omitted \(category not selected\).*Oak.*after\./);
      assert.match(content, /https:\/\/images\.example\.com\/oak\.png/);
      assert.doesNotMatch(content, /files\/web\/image-/);
    }
  } finally {
    window.close();
  }
});

test('shared file identities never borrow unchecked fallbacks or render unchecked occurrences as saved', async () => {
  const conversation = { title: 'Examples', exchanges: [{
    user: { role: 'user', parts: [
      { type: 'candidate', category: 'attachments', kind: 'download', locator: { kind: 'native', id: assetId }},
      { type: 'candidate', category: 'attachments', kind: 'download', caption: 'Missing locator' },
    ] },
    assistants: [{ role: 'assistant', parts: [
      { type: 'candidate', category: 'web', kind: 'image', locator: { kind: 'native', id: assetId }, boundary: true,
        rendition: publicHost + '/rendition.gif', preview: publicHost + '/preview.gif', caption: 'Web duplicate' },
      { type: 'marker', reason: 'unsupported' },
    ] }],
  }] };
  for (const [web, success] of [[false, true], [false, false], [true, false], [true, true]]) {
    const requests = [];
    const progress = [];
    const result = await collectFiles(conversation, { ...defaults.files, attachments: true, web }, {
      async nativeFile({ locator: { id } }, size) {
        requests.push(id);
        if (!success) throw new ExportError('denied');
        size(png.length);
        return new Blob([png], { type: 'image/png' });
      },
      async publicImage(url, size) {
        requests.push(url);
        size(gif.length);
        return new Blob([gif], { type: 'image/gif' });
      },
      check() {},
    }, signal(), (done, total) => progress.push([done, total]));
    assert.deepEqual(requests, [assetId, ...(web ? [assetId] : []),
      ...(web && !success ? [publicHost + '/rendition.gif'] : [])]);
    assert.deepEqual(progress, web ? [[1, 3], [2, 3], [3, 3]] : [[1, 2], [2, 2]]);
    assert.equal(result.files.length, Number(success) + Number(web));
    assert.deepEqual(result.warnings, {
      ...noWarnings, unsupported: 1, missing: success ? 1 : 2, placement: Number(web), rendition: Number(web && !success),
    });
    const { user, assistants: [assistant] } = result.conversation.exchanges[0];
    assert.equal(user.parts[0].type, success ? 'file' : 'marker');
    assert.equal(user.parts[2].text, ' (Missing locator)');
    assert.deepEqual(assistant.parts[0], web
      ? { type: 'file', category: 'web', name: 'Image', path: 'files/web/image-001.' + (success ? 'png' : 'gif'),
        mediaType: success ? 'image/png' : 'image/gif', presentation: 'image' }
      : { type: 'marker', reason: 'omitted', description: 'Web image omitted (category not selected)' });
    assert.equal(assistant.parts[1].text, ' (Web duplicate)');
  }
});

test('a retry for a selected image leaves progress totals unchanged', async () => {
  const { promise, requests, stages } = mixedExport([
    record('u', 'user', multimodal(image(assetId))),
    record('a', 'assistant', '![Image](' + publicHost + '/retry.gif)'),
  ], { ...options, files: { ...defaults.files, web: true } }, url => {
    if (url.pathname !== '/retry.gif') assert.fail('Unselected image requested');
    return requests.filter(request => request === url.href).length === 1 ? status(503) : imageResponse(gif, 'image/gif');
  });
  const { info } = await promise;
  assert.equal(info.files, 1);
  assert.equal(info.warnings.missing, 0);
  assert.equal(requests.filter(url => url.endsWith('/retry.gif')).length, 2);
  assert.ok(requests.every(url => !url.includes(assetId)));
  const progress = stages.filter(stage => stage.stage === 'files');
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
  assert.equal(info.files, 4);
  assert.deepEqual(info.warnings, { ...noWarnings, preview: 1 });
  assert.equal(requests.filter(url => url.includes('/oak.png')).length, 1);
  assert.doesNotMatch(requests.join('\n'), /outside-range|user-syntax|unneeded\.png|example\.com\/source/);
  assert.deepEqual(stages.filter(state => state.stage === 'files').map(state => state.done), [0, 1, 2, 3, 4]);
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.deepEqual(archive['files/web/image-002.gif'], gif);
  const document = new TextDecoder().decode(archive['ChatGPT-last-1.md']);
  assert.match(document, /Before !\[Image\]\(files\/web\/image-001.png\).*Full image.*!\[Image\]\(files\/web\/image-002.gif\).*Preview example.*after\./);
  assert.match(document, /- See !\[Image\]\(files\/web\/image-001.png\).*Oak.*and done\./);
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
  assert.equal(info.files, 0);
  assert.equal(info.warnings.missing, 7);
  assert.ok(info.name.endsWith('.md'));
  const output = await blob.text();
  assert.equal(output.match(/\[Web image unavailable\]/g)?.length, 7);
  assert.equal(output.match(/remains/g)?.length, 7);
  assert.doesNotMatch(output, /user:pass|127\.1|server\.local/);
  assert.equal(requests.filter(url => url.startsWith(publicHost)).length, 2);
  assert.doesNotMatch(requests.join('\n'), /sensitive|server\.local|insecure\.png/);

  const disabled = mixedExport(records, { ...options, files: defaults.files }, () => assert.fail('Images disabled'));
  const disabledResult = await disabled.promise;
  assert.equal((await disabledResult.blob.text()).match(/\[Web image omitted \(file export disabled\)\]/g)?.length, 7);
  assert.equal(disabled.stages.some(stage => stage.stage === 'files'), false);
});

test('image placement warning counts only selected boundary references', async () => {
  const records = [
    record('u', 'user', 'Question'),
    record('a', 'assistant', 'Visible answer', { metadata: { content_references: [
      { type: 'image_v2', images: [{ title: 'Associated gallery', content_url: publicHost + '/image.png' }] },
      { type: 'image_group', prompt_text: 'a search query alone' },
    ] } }),
  ];
  const disabled = await mixedExport(records, { ...options, files: defaults.files },
    () => assert.fail('Image export is disabled')).promise;
  assert.deepEqual(disabled.info.warnings, noWarnings);
  assert.match(await disabled.blob.text(), /Visible answer\n\n\[Web image omitted \(file export disabled\)\].*Associated gallery/);
  const unavailable = await mixedExport(records, options, () => status(403)).promise;
  assert.deepEqual(unavailable.info.warnings, { ...noWarnings, missing: 1, placement: 1 });
  assert.match(await unavailable.blob.text(), /Visible answer\n\n\[Web image unavailable\].*Associated gallery/);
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
  assert.equal(info.files, 2);
  assert.doesNotMatch(requests.join('\n'), /unrelated|pending|thumb/);
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.match(new TextDecoder().decode(archive['ChatGPT-last-1.md']),
    /First !\[Image\]\(files\/web\/image-001.png\).*Museum.*then !\[Image\]\(files\/web\/image-002.gif\).*Park.*end\./);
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
  assert.equal(info.files, 1);
  assert.equal(info.warnings.rendition, 1);
  assert.equal(info.warnings.preview, 0);
  assert.deepEqual(requests.filter(url => url.startsWith(publicHost)),
    [publicHost + '/original.png', publicHost + '/available.png']);
  assert.deepEqual(unzipSync(new Uint8Array(await blob.arrayBuffer()))['files/web/image-001.png'], png);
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
    chat, options: { ...options, range: { kind: 'all' }, files: { ...defaults.files, web: true } },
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

test('attachment metadata and file pointers preserve ownership, visible occurrences and order', async () => {
  const { normalize } = await import('../src/conversation/extraction.ts');
  const pointer = id => ({ content_type: 'file_asset_pointer', asset_pointer: 'file-service://' + id });
  const result = await normalize({ title: 'Attachments', chunks: [[
    record('u', 'user', multimodal(
      'before', pointer(assetId), 'between', pointer(assetId),
      { content_type: 'audio_asset_pointer', asset_pointer: 'sediment://file_stream001' },
      pointer('invalid'), 'after',
    ), { metadata: { attachments: [
      { id: secondAssetId, name: '録音.mp3', mime_type: 'audio/mpeg', size: 6 },
      { id: assetId, name: 'Résumé.pdf', mime_type: 'APPLICATION/PDF', size: 42 },
      { id: assetId, name: 'Résumé.pdf', mime_type: 'application/pdf', size: 42 },
      { id: 'invalid', name: 'Missing.docx' },
      { name: 'Other.zip' },
      { id: 'file_unknown001', name: 'opaque', mime_type: 'application/vnd.example.type' },
    ] } }),
    record('a', 'assistant', multimodal('answer', pointer('file_workspace01')), {
      metadata: { attachments: [{ id: 'file_workspace01', name: 'Workspace.txt' }] },
    }),
    record('tool', 'tool', multimodal(pointer('file_toolfile01'))),
    record('hidden', 'user', '', { metadata: { is_visually_hidden_from_conversation: true,
      attachments: [{ id: 'file_hidden001', name: 'Hidden.txt' }],
    } }),
  ]] }, signal());
  const [{ user, assistants }] = result.exchanges;
  const expected = { type: 'candidate', category: 'attachments', kind: 'download', locator: { kind: 'native', id: assetId },
    name: 'Résumé.pdf', mediaType: 'application/pdf', size: 42 };
  assert.deepEqual(user.parts, [
    { type: 'text', text: 'before' }, expected, { type: 'text', text: 'between' }, expected,
    { type: 'marker', reason: 'unsupported', description: 'Audio content is not supported' },
    { type: 'candidate', category: 'attachments', kind: 'download' }, { type: 'text', text: 'after' },
    { type: 'candidate', category: 'attachments', kind: 'download', locator: { kind: 'native', id: secondAssetId }, name: '録音.mp3', mediaType: 'audio/mpeg', size: 6 },
    { type: 'candidate', category: 'attachments', kind: 'download', name: 'Missing.docx' },
    { type: 'candidate', category: 'attachments', kind: 'download', name: 'Other.zip' },
    { type: 'candidate', category: 'attachments', kind: 'download', locator: { kind: 'native', id: 'file_unknown001' }, name: 'opaque', mediaType: 'application/vnd.example.type' },
  ]);
  assert.deepEqual(assistants, [{ role: 'assistant', parts: [{ type: 'text', text: 'answer' }] }]);
});

test('Created links keep inline positions, owners and file names', async () => {
  const { normalize } = await import('../src/conversation/extraction.ts');
  const expectedPath = '/mnt/data/Résumé draft(1).txt';
  const output = [
    '- Before [get the report][report] after.',
    '',
    '| Download | Status |',
    '| --- | --- |',
    '| [again](sandbox:///mnt/data/R%C3%A9sum%C3%A9\\ draft\\(1\\).txt) | saved |',
    '',
    '[report]: <sandbox:/mnt/data/R%C3%A9sum%C3%A9%20draft(1).txt> "Report caption"',
    '[useful]: https://example.com/source',
    '',
    '[External reference][useful], [external PDF](https://example.com/unrelated.pdf), bare sandbox:/mnt/data/bare.txt.',
    '',
    '~~~mermaid',
    'flowchart LR; A --> B; click A "[fake](sandbox:/mnt/data/fence.txt)"',
    '~~~',
    '',
    'Literal \x60[x](sandbox:/mnt/data/code.txt)\x60 and $[x](sandbox:/mnt/data/math.txt)$.',
    '',
    '[Malformed](sandbox:/mnt/data/bad%2G.txt) [Traversal](sandbox:/mnt/data/%2e%2e/secret.txt)',
    '[Host](sandbox://untrusted.test/mnt/data/file.txt) [Other root](sandbox:/tmp/file.txt)',
    '[Query](sandbox:/mnt/data/file.txt?key=x) [Fragment](sandbox:/mnt/data/file.txt#tag)',
  ].join('\n');
  const result = await normalize({ title: 'Created', chunks: [[
    record('u', 'user', '[user syntax](sandbox:/mnt/data/user.txt)'),
    record('a1', 'assistant', output, { metadata: { attachments: [{ id: assetId, name: 'Input.pdf' }] } }),
    record('tool', 'tool', '[hidden](sandbox:/mnt/data/tool.txt)'),
    record('draft', 'assistant', '[draft](sandbox:/mnt/data/draft.txt)', { channel: 'commentary' }),
    record('a2', 'assistant', '[Latest](sandbox:/mnt/data/R%C3%A9sum%C3%A9%20draft%281%29.txt)'),
    record(undefined, 'assistant', '[Unknown owner](sandbox:/mnt/data/file.txt)'),
  ]] }, signal());
  const [{ user, assistants }] = result.exchanges;
  assert.deepEqual(user.parts, [{ type: 'text', text: '[user syntax](sandbox:/mnt/data/user.txt)' }]);
  assert.equal(assistants.length, 3);
  const candidates = assistants.flatMap(message => message.parts).filter(part => part.type === 'candidate');
  assert.deepEqual(candidates.slice(0, 2), [
    { type: 'candidate', category: 'created', kind: 'download', locator: { kind: 'sandbox', messageId: 'a1', path: expectedPath },
      name: 'Résumé draft(1).txt', label: 'get the report', caption: 'Report caption', join: true },
    { type: 'candidate', category: 'created', kind: 'download', locator: { kind: 'sandbox', messageId: 'a1', path: expectedPath },
      name: 'Résumé draft(1).txt', label: 'again', join: true },
  ]);
  assert.deepEqual(candidates.filter(part => part.locator).map(part => part.locator.messageId), ['a1', 'a1', 'a2']);
  assert.deepEqual(candidates.filter(part => !part.locator).map(part => part.label),
    ['Malformed', 'Traversal', 'Host', 'Other root', 'Query', 'Fragment', 'Unknown owner']);
  const text = assistants[0].parts.filter(part => part.type === 'text').map(part => part.text).join('');
  assert.match(text, /- Before  after\./);
  assert.match(text, /\|  \| saved \|/);
  assert.match(text, /\[useful\]: https:\/\/example\.com\/source/);
  assert.match(text, /flowchart LR; A --> B; click A "\[fake\]\(sandbox:\/mnt\/data\/fence\.txt\)"/);
  for (const literal of ['bare', 'code', 'math']) assert.ok(text.includes('sandbox:/mnt/data/' + literal + '.txt'));
  assert.doesNotMatch(text, /\[report\]:|Input\.pdf|sandbox:\/mnt\/data\/(?:draft|tool)\.txt/);
});

function createdFileReference(id, label, name = label) {
  // The observed assistant content_reference had a native id, a library id,
  // a name and matched_text. Fixture identifiers and anchor text are local.
  return { id, library_file_id: 'libfile_fixture' + id.slice(5), matched_text: label, name };
}

test('saved Created references use the scoped native download and keep same-named revisions separate', async () => {
  const first = 'file_createdfirst';
  const second = 'file_createdsecond';
  const bad = 'file_createdbad01';
  const nativePath = id => '/backend-api/files/download/' + id;
  const label = 'sample.txt';
  const link = '[' + label + '](sandbox:/fixture/workspace/job/history/output/sample.txt)';
  const original = new TextEncoder().encode('First created response.\r\n');
  const revised = new TextEncoder().encode('Second created response.\n');
  const uploaded = new TextEncoder().encode('Uploaded file with the same filename.');
  const selected = { ...options, range: { kind: 'all' }, format: 'json' };
  const records = [
    record('u', 'user', 'Create a file', { metadata: { attachments: [
      { id: assetId, name: label, size: uploaded.length },
    ] } }),
    record('a1', 'assistant', 'Download ' + link, { metadata: {
      content_references: [createdFileReference(first, label)],
    } }),
    record('edit', 'user', 'Revise it'),
    record('a2', 'assistant', 'Here is ' + link, { metadata: {
      content_references: [createdFileReference(second, label)],
    } }),
    record('a3', 'assistant', '[Failed file](sandbox:/fixture/workspace/job/history/output/bad.txt)', { metadata: {
      content_references: [createdFileReference(bad, 'Failed file', 'bad.txt')],
    } }),
  ];
  const { promise, calls } = run((url, request) => {
    if (url.pathname === firstAsset) {
      assert.deepEqual([...url.searchParams], [['conversation_id', chat.id], ['inline', 'false']]);
      return fixtureMetadata(assetId);
    }
    if ([nativePath(first), nativePath(second), nativePath(bad)].includes(url.pathname)) {
      assert.deepEqual([...url.searchParams], [
        ['check_context_scopes_for_conversation_id', chat.id], ['download_intent', 'false'],
      ]);
      assert.equal(request.headers.get('Accept'), 'application/json');
      const id = url.pathname.split('/').at(-1);
      if (id === bad) return fixtureMetadata(second);
      return json({
        status: 'success', download_url: fixtureSigned(id), file_name: label,
        file_size_bytes: id === first ? original.length : revised.length, mime_type: null, metadata: null,
      });
    }
    assert.equal(url.pathname, estuary);
    const id = url.searchParams.get('id');
    assert.notEqual(id, bad);
    assert.equal(request.headers.get('Accept'), '*/*');
    return new Response(id === first ? original : id === second ? revised : uploaded, {
      headers: { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="sample.txt"' },
    });
  }, selected, records);
  const { blob, info } = await promise;
  assert.equal(info.files, 3);
  assert.deepEqual(info.warnings, { ...noWarnings, missing: 1 });
  assert.doesNotMatch(calls.join('\n'), /\/interpreter\/download|\/simple|libfile_/);
  assert.equal(calls.filter(path => path.startsWith(estuary + '?')).length, 3);
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  assert.deepEqual(Object.keys(archive), ['Example title.json', 'files/attachments/sample.txt',
    'files/created/sample.txt', 'files/created/sample (2).txt']);
  assert.deepEqual(archive['files/attachments/sample.txt'], uploaded);
  assert.deepEqual(archive['files/created/sample.txt'], original);
  assert.deepEqual(archive['files/created/sample (2).txt'], revised);
  const transcript = new TextDecoder().decode(archive['Example title.json']);
  const { exchanges } = JSON.parse(transcript);
  assert.equal(exchanges[0].assistants[0].parts[1].path, 'files/created/sample.txt');
  assert.equal(exchanges[1].assistants[0].parts[1].path, 'files/created/sample (2).txt');
  assert.equal(exchanges[1].assistants[1].parts[0].reason, 'unavailable');
  assert.doesNotMatch(transcript, /file_created|libfile_|sandbox:/);

  const disabled = run(url => {
    if (url.pathname === firstAsset) return fixtureMetadata(assetId);
    assert.equal(url.pathname, estuary);
    assert.equal(url.searchParams.get('id'), assetId);
    return new Response(uploaded);
  }, { ...selected, files: { ...selected.files, created: false } }, records);
  const result = await disabled.promise;
  assert.equal(result.info.files, 1);
  assert.equal(result.info.warnings.missing, 0);
  assert.doesNotMatch(disabled.calls.join('\n'), /file_created|check_context_scopes_for_conversation_id/);
});

test('Created reference anchors disambiguate equal labels across stored text and the visible fallback', async () => {
  const { normalize } = await import('../src/conversation/extraction.ts');
  const label = 'sample.txt';
  const first = '[' + label + '](sandbox:/fixture/one/sample.txt)';
  const second = '[' + label + '](sandbox:/fixture/two/sample.txt)';
  const raw = 'Original prose before the links. ' + first + ' and ' + second;
  const fallback = second + ' is newer than ' + first;
  const ids = ['file_createdone', 'file_createdtwo'];
  const content_references = [first, second].map((link, index) => {
    const start = raw.indexOf(link) + 1;
    return { ...createdFileReference(ids[index], label), start_idx: start, end_idx: start + label.length };
  });
  const normalizeReply = async (content, metadata, previous = []) => {
    const result = await normalize({ title: 'Anchors', chunks: [[
      ...previous, record('assistant', 'assistant', content, { metadata }),
    ]] }, signal());
    return result.exchanges.at(-1).assistants[0].parts.filter(part => part.type === 'candidate');
  };
  const positioned = await normalizeReply(raw, { content_references,
    model_dil_v2: { appData: {}, fallbackMarkdown: fallback },
  });
  assert.deepEqual(positioned.map(part => part.locator?.id), [ids[1], ids[0]]);
  assert.deepEqual(positioned.map(part => part.label), [label, label]);

  const ambiguous = await normalizeReply(first + ' and ' + second, {
    content_references: ids.map(id => createdFileReference(id, label)),
  });
  assert.deepEqual(ambiguous.map(part => part.locator), [undefined, undefined]);

  const unrelated = await normalizeReply(first, { content_references: [
    createdFileReference(ids[0], 'Another visible label', label),
  ] });
  assert.equal(unrelated[0].locator, undefined);

  const input = await normalizeReply(first, { content_references: [createdFileReference(ids[0], label)] }, [
    record('u', 'user', 'Open this', { metadata: { attachments: [{ id: ids[0], name: label }] } }),
  ]);
  assert.equal(input[0].locator, undefined);
});

test('Created historical files keep original bytes and labels in all four formats', async () => {
  const path = '/mnt/data/results/Résumé (final) #100%.txt';
  const href = 'sandbox:/mnt/data/results/R%C3%A9sum%C3%A9%20%28final%29%20%23100%25.txt';
  const versions = [
    { owner: 'answer-first', id: 'file_revision01', data: '\ufeffFirst version\r\nΕλληνικά\r\n' },
    { owner: 'answer-next', id: 'file_revision02', data: 'Second version\nעברית\n' },
  ];
  const records = [
    record('u1', 'user', 'Make a report'),
    record('answer-first', 'assistant', '- Before [first draft][report] after. Again [get it](' + href + ').\n\n' +
      '[report]: ' + href + ' "Source report"\n\n[public link](https://example.com/report)'),
    record('u2', 'user', 'Revise the report'),
    record('answer-next', 'assistant', '| Output | Status |\n| --- | --- |\n| [latest draft](' + href + ') | ready |'),
    record('a3', 'assistant', multimodal('[screenshot](sandbox:/mnt/data/image-001.png)', image(secondAssetId))),
    record('a4', 'assistant', '[empty](sandbox:/mnt/data/empty.txt)'),
    record('a5', 'assistant', '[archive](sandbox:/mnt/data/Results.zip)'),
  ];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const originalZip = zipSync({ 'results.csv': encoder.encode('Scenario,Result\nBaseline,Pass\n') });
  const { window } = new JSDOM();
  try {
    for (const format of formats) {
      const { promise, requests } = mixedExport(records, { ...options, format, range: { kind: 'all' } }, (url, request) => {
        if (url.pathname === secondAsset) return fixtureMetadata(secondAssetId);
        if (url.pathname === sandboxRoute) {
          assert.equal(request.headers.get('chatgpt-account-id'), 'fixture-account');
          assert.equal(request.headers.get('Accept'), 'application/json');
          const owner = url.searchParams.get('message_id');
          const version = versions.find(entry => entry.owner === owner);
          if (owner === 'a3') {
            assert.equal(url.searchParams.get('sandbox_path'), '/mnt/data/image-001.png');
            return sandboxMetadata('file_createdpng', { file_size_bytes: png.length });
          }
          if (owner === 'a4') {
            assert.equal(url.searchParams.get('sandbox_path'), '/mnt/data/empty.txt');
            return sandboxMetadata('file_createdzero', { file_size_bytes: 0 });
          }
          if (owner === 'a5') {
            assert.equal(url.searchParams.get('sandbox_path'), '/mnt/data/Results.zip');
            return sandboxMetadata('file_createdzip', { file_size_bytes: originalZip.length });
          }
          assert.equal(url.searchParams.get('sandbox_path'), path);
          assert.ok(version);
          return sandboxMetadata(version.id, owner === 'answer-first'
            ? { metadata: { file_id: version.id }, file_name: 'Report.Final.txt', file_size_bytes: encoder.encode(version.data).length }
            : {});
        }
        assert.equal(url.pathname, estuary);
        const id = url.searchParams.get('id');
        if (id === secondAssetId || id === 'file_createdpng') return imageResponse(png, 'image/png');
        if (id === 'file_createdzero') return new Response(null);
        if (id === 'file_createdzip') return new Response(originalZip);
        const version = versions.find(entry => entry.id === id);
        assert.ok(version);
        return new Response(encoder.encode(version.data), { headers: id === versions[0].id
          ? { 'Content-Type': 'text/plain' }
          : { 'Content-Type': 'text/plain', 'Content-Disposition': "attachment; filename*=UTF-8''Report.Final.txt" } });
      }, window);
      const { blob, info } = await promise;
      assert.equal(info.files, 6);
      assert.deepEqual(info.warnings, noWarnings);
      const lookups = requests.map(value => new URL(value)).filter(url => url.pathname === sandboxRoute);
      assert.deepEqual(lookups.map(url => url.searchParams.get('message_id')), ['answer-first', 'answer-next', 'a3', 'a4', 'a5']);
      assert.ok(lookups.every(url => !url.searchParams.has('download_intent')));
      assert.match(lookups[0].search, /sandbox_path=%2Fmnt%2Fdata%2Fresults%2FR%C3%A9sum%C3%A9\+%28final%29\+%23100%25.txt/);
      const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
      const filepath = 'files/created/Report.Final.txt';
      const revisedPath = 'files/created/Report.Final (2).txt';
      assert.deepEqual(Object.keys(archive), ['ChatGPT.' + format, filepath, revisedPath,
        'files/created/image-001.png', 'files/created/image-002.png', 'files/created/empty.txt', 'files/created/Results.zip']);
      assert.deepEqual(archive[filepath], encoder.encode(versions[0].data));
      assert.deepEqual(archive[revisedPath], encoder.encode(versions[1].data));
      assert.deepEqual(archive['files/created/empty.txt'], new Uint8Array());
      assert.deepEqual(archive['files/created/Results.zip'], originalZip);
      const rendered = decoder.decode(archive['ChatGPT.' + format]);
      assert.doesNotMatch(rendered, /sandbox:|fixture-only|answer-first|file_revision|^\[report\]:/m);
      assert.match(rendered, /first draft/);
      assert.match(rendered, /get it/);
      assert.match(rendered, /Source report/);
      if (format === 'txt') {
        assert.match(rendered, /- Before first draft \[File: files\/created\/Report\.Final\.txt\].* after\./);
        assert.match(rendered, /\| latest draft \[File: files\/created\/Report\.Final \(2\)\.txt\].* \| ready \|/);
      } else if (format === 'md') {
        assert.match(rendered, /\[first draft\]\(files\/created\/Report\.Final\.txt\)/);
        assert.match(rendered, /\[latest draft\]\(files\/created\/Report\.Final%20%282%29\.txt\)/);
        assert.match(rendered, /!\[Image\]\(files\/created\/image-002\.png\)/);
      } else if (format === 'json') {
        const parsed = JSON.parse(rendered);
        assert.equal(parsed.schemaVersion, 3);
        const files = parsed.exchanges.flatMap(exchange => exchange.assistants.flatMap(m => m.parts))
          .filter(part => part.type === 'file');
        assert.deepEqual(files.slice(0, 3), [
          { type: 'file', category: 'created', name: 'first draft', path: filepath, mediaType: 'text/plain', presentation: 'link' },
          { type: 'file', category: 'created', name: 'get it', path: filepath, mediaType: 'text/plain', presentation: 'link' },
          { type: 'file', category: 'created', name: 'latest draft', path: revisedPath, mediaType: 'text/plain', presentation: 'link' },
        ]);
      } else {
        const doc = new window.DOMParser().parseFromString(rendered, 'text/html');
        assert.equal(doc.querySelector('li a[download]').textContent, 'first draft');
        assert.equal(doc.querySelector('td a[download]').getAttribute('href'), 'files/created/Report.Final%20%282%29.txt');
        assert.ok(doc.querySelector('a[href="https://example.com/report"]:not([download])'));
        assert.ok(doc.querySelector('img[src="files/created/image-002.png"]'));
      }
    }
  } finally { window.close(); }
});

test('failed Created references preserve readable labels, with no active or guessed fallback links', async () => {
  const records = [
    record('u', 'user', 'Keep the prior discussion.'),
    record('expired', 'assistant', 'Before [my first draft][draft] after.\n\n' +
      '[draft]: sandbox:/mnt/data/Report.pdf\n\n[External PDF](https://example.com/guide.pdf)'),
    record('card-only', 'assistant', {
      content_type: 'file_asset_pointer', asset_pointer: 'file-service://file_unverified',
      name: 'Another file.docx',
    }),
  ];
  for (const created of [false, true]) {
    const { promise, requests } = mixedExport(records, { ...options, files: { ...defaults.files, created } }, url => {
      assert.equal(url.pathname, sandboxRoute);
      return Response.json({ detail: 'ace_pod_expired' }, { status: 404 });
    });
    const { info, blob } = await promise;
    assert.deepEqual(requests.filter(value => ![root, session].includes(new URL(value).pathname))
      .map(value => new URL(value).pathname), created ? [sandboxRoute] : []);
    assert.equal(info.files, 0);
    assert.equal(info.messages, 3);
    assert.deepEqual(info.warnings, { ...noWarnings, missing: created ? 2 : 0 });
    assert.equal(blob.type, 'text/markdown;charset=utf-8');
    const transcript = await blob.text();
    assert.match(transcript, /Keep the prior discussion/);
    assert.match(transcript, /Before .*Created file “Report\.pdf” .*\(my first draft\) after\./);
    assert.match(transcript, /Created file “Another file\.docx”/);
    assert.match(transcript, /\[External PDF\]\(https:\/\/example\.com\/guide\.pdf\)/);
    assert.doesNotMatch(transcript, /sandbox:|file_unverified|^\[draft\]:|files\/created\//m);
  }
});

test('mixed archive bytes and encoded attachment references agree in all four formats', async () => {
  // These byte fixtures exercise the established signed response contract.
  // They do not establish which delivery responses a real account receives.
  const filename = '研究 [Draft] (2) #100%.tar.gz';
  const bytes = Uint8Array.of(0, 223, 144, 12);
  const entries = [
    { id: assetId, name: filename, bytes, deliveryType: 'application/gzip' },
    { id: secondAssetId, name: 'Photo.PNG', bytes: png, deliveryType: 'application/octet-stream' },
    { id: 'file_zero00001', name: 'Empty.txt', bytes: new Uint8Array(), type: 'text/plain' },
    { id: 'file_opaque001', name: 'README', bytes: Uint8Array.of(7, 0, 89) },
    { id: 'file_html00001', name: 'Active.html', bytes: new TextEncoder().encode('<script>example</script>'), type: 'text/html' },
    { id: 'file_svg000001', name: 'Vector.svg', bytes: new TextEncoder().encode('<svg onload="example()"></svg>'), type: 'image/svg+xml' },
    { id: 'file_pdf000001', name: 'Example.pdf', bytes: new TextEncoder().encode('%PDF-1.7 sample'), type: 'application/pdf' },
    { id: 'file_json00001', name: 'Data.json', bytes: new TextEncoder().encode('{"value":1}'), type: 'application/json' },
    { id: 'file_text00001', name: 'README.md', bytes: new TextEncoder().encode('Markdown'), type: 'text/plain' },
    { id: 'file_audio0001', name: 'Audio.mp3', bytes: Uint8Array.of(73, 68, 51, 89, 8), type: 'audio/mpeg' },
    { id: 'file_video0001', name: 'Video.mp4', bytes: Uint8Array.of(0, 0, 0, 20, 2), type: 'video/mp4' },
  ];
  const renderedPath = 'files/attachments/%E7%A0%94%E7%A9%B6%20%5BDraft%5D%20%282%29%20%23100%25.tar.gz';
  const literalPath = 'files/attachments/' + filename;
  const generated = 'file_generated1';
  const records = [
    record('u', 'user', multimodal('**Before**', {
      content_type: 'file_asset_pointer', asset_pointer: 'file-service://' + assetId,
    }, 'after'), { metadata: { attachments: [
      ...entries.map(({ id, name, bytes, type }) => ({ id, name, size: bytes.length, mime_type: type })),
      { name: 'Unavailable.xlsx' },
    ] } }),
    record('a', 'assistant', multimodal(
      '![Web caption](' + publicHost + '/web.gif) and a [guide](https://example.test/guide).\n\n' +
      '[Broken](files/attachments/absent.pdf) and [Traversal](files/attachments/%2E%2E/absent.pdf).\n\n' +
      '![Remote](https://127.0.0.1/private.gif) <img src="https://example.test/raw.png">',
      image(generated),
    )),
  ];
  const { window } = new JSDOM();
  try {
    for (const format of formats) {
      const { promise } = mixedExport(records, { ...options, format }, url => {
        if (url.pathname === '/web.gif') return imageResponse(gif, 'image/gif');
        const id = url.searchParams.get('id') ?? url.pathname.split('/').at(-1);
        if (url.pathname.startsWith('/backend-api/files/download/')) return fixtureMetadata(id);
        assert.equal(url.pathname, estuary);
        if (id === generated) return imageResponse(png, 'image/png');
        const file = entries.find(item => item.id === id);
        assert.ok(file);
        const type = file.deliveryType ?? file.type;
        return type ? imageResponse(file.bytes, type) : new Response(file.bytes);
      }, window);
      const { blob, info } = await promise;
      assert.equal(info.name, 'ChatGPT-last-1.zip');
      assert.equal(info.files, entries.length + 2);
      assert.deepEqual(info.warnings, { ...noWarnings, missing: 2 });
      const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
      const documentName = 'ChatGPT-last-1.' + format;
      assert.deepEqual(Object.keys(archive), [documentName, ...entries.map(file => 'files/attachments/' + file.name),
        'files/web/image-001.gif', 'files/created/image-001.png']);
      for (const file of entries) assert.deepEqual(archive['files/attachments/' + file.name], file.bytes);
      const transcript = new TextDecoder().decode(archive[documentName]);
      assert.match(transcript, /Unavailable\.xlsx/);
      assert.doesNotMatch(transcript, /fixture-only|test-token|asset_pointer|fixture-account|file_zero00001/);
      if (format === 'txt') {
        assert.ok(transcript.includes('Before\n\n[File: ' + literalPath + ']\n\nafter'));
        assert.ok(transcript.includes('[Image: files/attachments/Photo.PNG]'));
      } else if (format === 'md') {
        assert.ok(transcript.includes('**Before**\n\n[研究 &#91;Draft&#93; (2) #100%.tar.gz](' + renderedPath + ')\n\nafter'));
        assert.match(transcript, /!\[Photo.PNG\]\(files\/attachments\/Photo.PNG\)/);
        assert.match(transcript, /\[Vector.svg\]\(files\/attachments\/Vector.svg\)/);
        assert.doesNotMatch(transcript, /!\[Vector|<img src=/);
      } else if (format === 'json') {
        const result = JSON.parse(transcript);
        const parts = result.exchanges[0].user.parts;
        assert.equal(result.schemaVersion, 3);
        assert.deepEqual(parts.slice(0, 3), [
          { type: 'text', text: '**Before**' },
          { type: 'file', category: 'attachments', path: literalPath, name: filename, mediaType: 'application/gzip',
            presentation: 'link' },
          { type: 'text', text: 'after' },
        ]);
        assert.deepEqual(parts.find(part => part.name === 'README'), {
          type: 'file', category: 'attachments', path: 'files/attachments/README', name: 'README', presentation: 'link',
        });
        assert.equal(parts.find(part => part.name === 'Vector.svg').presentation, 'link');
      } else {
        const doc = new window.DOMParser().parseFromString(transcript, 'text/html');
        assert.equal(doc.querySelector('a').getAttribute('href'), renderedPath);
        assert.equal(doc.querySelector('a').textContent, filename);
        assert.deepEqual([...doc.querySelectorAll('img')].map(node => node.getAttribute('src')),
          ['files/attachments/Photo.PNG', 'files/web/image-001.gif', 'files/created/image-001.png']);
        assert.ok(doc.querySelector('a[href="files/attachments/Active.html"][download]'));
        assert.ok(!doc.querySelector('a[href="https://example.test/guide"][download]'));
        assert.ok(doc.querySelector('a[href="https://example.test/guide"]'));
        assert.equal(doc.querySelector('a[href*="absent"], script, iframe, object, svg'), null);
      }
    }
  } finally {
    window.close();
  }
});

test('deterministic portable names preserve Unicode, extensions and distinct attachment identities', async () => {
  const names = ['../folder/Résumé.Final.pdf', 'C:\\folder\\RE\u0301SUME\u0301.FINAL.PDF',
    'Résumé.Final (2).pdf', 'Re:sume.txt', 'Resume.txt', 'CON.pdf', '\u202eLPT¹',
    'plain', '🪐'.repeat(200) + '.csv', '', '  ../  ...  ', 'a..b...'];
  const fixture = names.map((name, index) => ({
    id: 'file_attach' + String(index).padStart(2, '0'), name, size: 1, mime_type: 'application/pdf',
  }));
  const { promise } = mixedExport([record('u', 'user', '', { metadata: { attachments: fixture } })],
    { ...options, format: 'json' }, url => {
      if (url.pathname === estuary) return imageResponse(Uint8Array.of(42), 'application/pdf');
      return fixtureMetadata(url.pathname.split('/').at(-1));
    });
  const { blob, info } = await promise;
  assert.deepEqual(info.warnings, noWarnings);
  const archive = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const [, ...paths] = Object.keys(archive);
  const expected = [
    'Résumé.Final.pdf', 'RÉSUMÉ.FINAL (2).PDF', 'Résumé.Final (2) (2).pdf', 'Resume.txt', 'Resume (2).txt',
    'attachment-006.pdf', 'attachment-007.pdf', 'plain', '🪐'.repeat(44) + '.csv',
    'attachment-010.pdf', 'attachment-011.pdf', 'a..b',
  ];
  assert.deepEqual(paths, expected.map(name => 'files/attachments/' + name));
  assert.ok(paths.every(path => Buffer.byteLength(path.split('/').at(-1)) <= 180));
  assert.equal(info.files, names.length);
  const result = JSON.parse(new TextDecoder().decode(archive['ChatGPT-last-1.json']));
  const [text, ...references] = result.exchanges[0].user.parts;
  assert.deepEqual(text, { type: 'text', text: '' });
  assert.ok(references.every(part => part.type === 'file'));
  assert.deepEqual(references.map(file => file.path), paths);
  assert.equal(references[0].name, 'Résumé.Final.pdf');
  assert.equal(references[3].name, 'Re:sume.txt');
});

test('attachment delivery rejects ambiguous responses and truncation and handles transparent encoding', async t => {
  const bytes = Uint8Array.of(0, 3, 56, 180);
  const cases = [
    ['encoded delivery', { size: 4 }, () => new Response(bytes, {
      headers: { 'Content-Encoding': 'gzip', 'Content-Length': '48' },
    }), true],
    ['declared size mismatch', { size: 8 }, () => new Response(bytes), false],
    ['identity content length mismatch', {}, () => new Response(bytes, { headers: { 'Content-Length': '8' } }), false],
    ['unconfirmed empty response', {}, () => new Response(null), false],
    ['API JSON with a PDF declaration', { mime_type: 'application/pdf' }, () => json({ error: 'denied' }), false],
    ['ambiguous HTML without attachment metadata', {}, () => imageResponse('<html>Access denied</html>', 'text/html'), false],
    ['zero bytes confirmed by delivery', {}, () => new Response(null,
      { headers: { 'Content-Length': '0', 'Content-Disposition': 'attachment' } }), true],
    ['partial content', { size: 4 }, () => new Response(bytes,
      { status: 206, headers: { 'Content-Range': 'bytes 0-3/8' } }), false],
    ['permanent access denial', {}, () => status(403), false],
    ['oversized declared size', { size: 64 * 1024 * 1024 + 1 }, () => assert.fail('Oversized file must not be requested'), false],
  ];
  for (const [label, metadata, response, saved] of cases) {
    await t.test(label, async () => {
      const { promise, calls } = run(url => url.pathname === estuary ? response() : fixtureMetadata(assetId), options, [
        record('u', 'user', 'Keep this complete text.', { metadata: { attachments: [
          { id: assetId, name: 'sample', ...metadata },
        ] } }),
      ]);
      const { info, blob } = await promise;
      assert.equal(info.files, Number(saved));
      assert.equal(info.warnings.missing, Number(!saved));
      assert.equal(info.warnings.oversized, Number(label === 'oversized declared size'));
      assert.equal(calls.filter(path => path.startsWith(estuary + '?')).length, label === 'oversized declared size' ? 0 : 1);
      const archive = saved ? unzipSync(new Uint8Array(await blob.arrayBuffer())) : undefined;
      if (archive) assert.deepEqual(archive['files/attachments/sample'], label.startsWith('zero') ? new Uint8Array() : bytes);
      const transcript = archive ? new TextDecoder().decode(archive['Example title-last-1.md']) : await blob.text();
      assert.match(transcript, /Keep this complete text\./);
      if (!saved) assert.match(transcript, /Attachment “sample” unavailable/);
    });
  }
});

test('in-flight aggregate size failure aborts the other active transfer and leaves the queue stopped', async () => {
  const chunk = new Blob([new Uint8Array(1024 * 1024)]);
  const large = new Blob(Array(64).fill(chunk));
  const active = deferred();
  const stopped = deferred();
  const requests = [];
  const conversation = { title: 'Examples', exchanges: [{
    user: { role: 'user', parts: Array.from({ length: 6 }, (_, index) =>
      ({ type: 'candidate', category: 'attachments', kind: 'download', locator: { kind: 'native', id: 'file_fixture0' + index }})) },
    assistants: [],
  }] };
  const promise = collectFiles(conversation, options.files, {
    async nativeFile({ locator: { id } }, size, transferSignal) {
      const index = Number(id.at(-1));
      requests.push(index);
      if (index < 3) {
        size(large.size);
        return large;
      }
      if (index === 3) {
        size(large.size - 1);
        active.resolve();
        await new Promise((_, reject) => transferSignal.addEventListener('abort', () => {
          stopped.resolve();
          reject(transferSignal.reason);
        }, { once: true }));
      }
      assert.equal(index, 4);
      await active.promise;
      size(2);
      assert.fail('The aggregate cap must reject the in-flight bytes');
    },
    publicImage: () => assert.fail('No public file expected'),
    check() {},
  }, signal(), () => {});
  await assert.rejects(promise, { code: 'size' });
  await stopped.promise;
  assert.deepEqual(requests, [0, 1, 2, 3, 4]);
});

test('ZIP overhead counts against the final size even when uncompressed entries fit', async () => {
  const block = new Blob([new Uint8Array(1024 * 1024)]);
  const large = new Blob(Array(64).fill(block));
  const document = new Blob(['a']);
  const files = Array.from({ length: 4 }, (_, index) => ({
    category: 'attachments', presentation: 'link', path: 'files/attachments/file-' + index,
    blob: index === 3 ? large.slice(1) : large,
  }));
  assert.equal(document.size + files.reduce((size, file) => size + file.blob.size, 0), fileLimit);
  await assert.rejects(packageFile(document, 'Example.txt', files, signal()), { code: 'size' });
});
