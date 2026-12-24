// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAcquisition } from '../src/conversation/acquisition.ts';
import { normalize, select } from '../src/conversation/extraction.ts';
import { exportConversation } from '../src/export/pipeline.ts';
import { defaults, pause } from '../src/shared/model.ts';
import {
  assetId, chat, deferred, estuary, json, legacy, page, png, record, root,
  sandboxMetadata, sandboxRoute, session, signal, simulated, status,
} from './fixtures.mjs';

function acquisition(route, fields = {}) {
  const { fetch, calls } = simulated(route);
  const counts = [];
  const activity = [];
  const pauses = [];
  const source = createAcquisition({
    chat, signal: signal(), checkSource() {}, readAccount: () => 'test-account',
    progress: (...progress) => counts.push(progress), requestProgress: update => activity.push(update),
    fetch, wait: async ms => { pauses.push(ms); }, ...fields,
  });
  return { source, calls, counts, activity, pauses };
}
const kind = code => error => error.code === code;

test('latest and sequential 25-turn batches preserve order and an exchange spanning pages', async () => {
  const records = Array.from({ length: 121 }, (_, i) =>
    record('r' + i, i % 2 === 0 ? 'user' : 'assistant', 'line ' + i));
  // Deliberately split one exchange after its user and overlap one record at a page boundary.
  const latest = page(records.slice(72), true, 'older-1', { title: 'Most recent title', current_node: 'r120' });
  const older = page(records.slice(24, 73), true, 'older-2', { current_node: 'r120' });
  const oldest = page(records.slice(0, 24), false, null, { current_node: 'r120' });
  const { source, calls, counts } = acquisition((url, options) => {
    assert.equal(options.headers.get('chatgpt-account-id'), 'test-account');
    assert.equal(url.searchParams.get('num_turns'), '25');
    assert.equal(url.searchParams.get('include_has_versions'), 'true');
    const before = url.searchParams.get('before');
    if (url.pathname === root && !before) return json(latest);
    if (url.pathname === root + '/messages' && before === 'older-1') return json(older);
    if (url.pathname === root + '/messages' && before === 'older-2') return json(oldest);
    assert.fail('Unexpected request');
  });

  const loaded = await source.load();
  const normalized = await normalize(loaded, signal());
  assert.equal(loaded.title, 'Most recent title');
  assert.deepEqual(counts, [[1, 49], [2, 98], [3, 122]]);
  assert.equal(normalized.exchanges.length, 61);
  assert.deepEqual(normalized.exchanges[35].assistants[0].parts, [{ type: 'text', text: 'line 71' }]);
  assert.deepEqual(normalized.exchanges.at(-1).assistants, []);
  assert.equal(select(normalized, { kind: '10' }).exchanges[0].user.parts[0].text, 'line 102');
  await source.verify();
  assert.deepEqual(calls.map(path => path.split('?')[0]), [
    session, root, root + '/messages', root + '/messages', session, root,
  ]);
});

test('fallback only uses response shape and 404/405 conditions, with title from the applicable page', async () => {
  const calls = [];
  const latest = page([record('b', 'assistant', 'answer')], true, 'before-b', { title: 'Actual chat' });
  const { source } = acquisition(url => {
    calls.push(url.pathname);
    if (url.pathname === root && !url.searchParams.has('before')) return json({ title: 'Stub', messages: null });
    if (url.pathname === root + '/messages' && !url.searchParams.has('before')) return json(latest);
    if (url.pathname === root + '/messages') return status(405);
    return json(page([record('a', 'user', 'prompt')]));
  });
  const loaded = await source.load();
  assert.deepEqual(calls, [root, root + '/messages', root + '/messages', root]);
  assert.equal(loaded.title, 'Actual chat');
  assert.equal((await normalize(loaded, signal())).exchanges[0].assistants.length, 1);
});

test('legacy fallback walks only the active parent chain, including a regenerated reply', async () => {
  const thread = {
    current_node: 'node-regenerated', title: 'Branch',
    mapping: {
      root: { parent: null, message: null },
      question: { parent: 'root', message: record('u', 'user', 'question') },
      old: { parent: 'question', message: record('a1', 'assistant', 'obsolete') },
      'node-regenerated': { parent: 'question', message: record('a2', 'assistant', 'regenerated') },
      edited: { parent: 'root', message: record('edit', 'user', 'different branch') },
    },
  };
  const { source, calls, counts } = acquisition(url => url.pathname === legacy ? json(thread) : status(404));
  const normalized = await normalize(await source.load(), signal());
  assert.deepEqual(calls.map(path => path.split('?')[0]), [session, root, legacy]);
  assert.deepEqual(counts, [[1, 2]]);
  assert.equal(normalized.exchanges[0].assistants[0].parts[0].text, 'regenerated');
  assert.equal(normalized.exchanges.length, 1);
});

test('missing pointer, missing node or parent, and cycles fail the entire tree', async t => {
  const value = record('u', 'user', 'question');
  for (const [name, tree] of Object.entries({
    'missing pointer': { mapping: {} },
    'missing node': { current_node: 'missing', mapping: {} },
    'missing parent': { current_node: 'leaf', mapping: { leaf: { message: value } } },
    'cyclic parent': { current_node: 'leaf', mapping: { leaf: { parent: 'leaf', message: value } } },
    'unknown message': { current_node: 'leaf', mapping: { leaf: { parent: null } } },
  })) {
    await t.test(name, async () => {
      await assert.rejects(acquisition(() => json(tree)).source.load(), kind('history'));
    });
  }
});

test('pagination refuses unknown status, wrong latest page, empty pages, stalled cursors and reordered overlap', async t => {
  const a = record('a', 'user', 'first');
  const b = record('b', 'assistant', 'second');
  const c = record('c', 'assistant', 'third');
  const cases = {
    'missing page status': [{ messages: [b] }],
    'newer page exists': [{ ...page([b]), page_info: { has_previous_page: false, has_next_page: true } }],
    'no cursor': [page([b], true)],
    'empty latest with older history': [page([], true, 'older')],
    'empty older page': [page([b], true, 'older'), page([])],
    'older response has no end flag': [page([b], true, 'older'), { messages: [a], page_info: {} }],
    'repeated cursor': [page([b], true, 'older'), page([a], true, 'older')],
    'repeated records with another cursor': [page([b], true, 'older'), page([b], true, 'other')],
    'older overlap contradicts newer order': [page([b, c], true, 'older'), page([a, c, b])],
  };
  for (const [name, [first, older]] of Object.entries(cases)) {
    await t.test(name, async () => {
      await assert.rejects(acquisition(url => json(url.searchParams.has('before') ? older : first)).source.load(),
        kind('history'));
    });
  }
});

test('denial, malformed JSON, and malformed messages do not trigger fallback', async t => {
  for (const [name, reply, code] of [
    ['denied', () => status(403), 'denied'],
    ['sign in required', () => status(401), 'signedOut'],
    ['malformed JSON', () => new Response('not JSON'), 'schema'],
    ['malformed messages', () => json({ messages: {} }), 'history'],
  ]) {
    await t.test(name, async () => {
      const { source, calls } = acquisition(reply);
      await assert.rejects(source.load(), kind(code));
      assert.equal(calls.length, 2);
    });
  }
});

test('logged-out session stops before requesting private conversation data', async () => {
  const calls = [];
  const { source } = acquisition(() => assert.fail(), {
    fetch: async url => {
      calls.push(url.pathname);
      return json({ user: null });
    },
  });
  await assert.rejects(source.load(), kind('signedOut'));
  assert.deepEqual(calls, [session]);
});

test('retry policy respects attempts, transient statuses, Retry-After and the wait ceiling', async () => {
  let attempt = 0;
  const { source, activity, pauses } = acquisition(() => {
    attempt++;
    if (attempt === 1) return status(429, { 'Retry-After': '7' });
    if (attempt === 2) return status(503);
    return json(page([record('a', 'user', 'available')]));
  });
  assert.equal((await source.load()).chunks[0].length, 1);
  assert.deepEqual(pauses, [7000, 4000]);
  assert.deepEqual(activity.filter(update => update?.delay), [
    { kind: 'latest', attempt: 1, delay: 7000, status: 429 },
    { kind: 'latest', attempt: 2, delay: 4000, status: 503 },
  ]);
  const limited = acquisition(() => status(429, { 'Retry-After': '61' }));
  await assert.rejects(limited.source.load(), kind('rateLimit'));
  assert.deepEqual(limited.pauses, []);
  const down = acquisition(() => status(502));
  await assert.rejects(down.source.load(), kind('service'));
  assert.deepEqual(down.pauses, [2000, 4000]);
});

test('per-request timeout retries, but cancellation aborts active requests and backoff', async t => {
  const abortable = signal => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  await t.test('timeouts exhaust three attempts', async () => {
    const { source, pauses, calls } = acquisition((_url, { signal }) => abortable(signal), { timeout: 5 });
    await assert.rejects(source.load(), kind('timeout'));
    assert.equal(calls.length, 4);
    assert.deepEqual(pauses, [2000, 4000]);
  });
  await t.test('active request cancels without a retry', async () => {
    const controller = new AbortController();
    const entered = deferred();
    const { source, pauses } = acquisition((_url, { signal }) => {
      entered.resolve();
      return abortable(signal);
    }, { signal: controller.signal });
    const loading = source.load();
    await entered.promise;
    controller.abort();
    await assert.rejects(loading, { name: 'AbortError' });
    assert.deepEqual(pauses, []);
  });
  await t.test('backoff cancels before the next attempt', async () => {
    const controller = new AbortController();
    const entered = deferred();
    const { source, calls } = acquisition(() => status(408), {
      signal: controller.signal, wait: (_delay, signal) => {
        entered.resolve();
        return abortable(signal);
      },
    });
    const loading = source.load();
    await entered.promise;
    controller.abort();
    await assert.rejects(loading, { name: 'AbortError' });
    assert.equal(calls.length, 2);
  });
});

test('changed branch, account, recent content, and active generation prevent handoff', async t => {
  const baseline = record('a', 'assistant', 'original');
  await t.test('pages with inconsistent active nodes', async () => {
    const { source } = acquisition(url => json(url.searchParams.has('before')
      ? page([record('u', 'user', 'first')], false, null, { current_node: 'other' })
      : page([baseline], true, 'cursor', { current_node: 'a' })));
    await assert.rejects(source.load(), kind('modified'));
  });
  await t.test('content changes without a node change', async () => {
    let answer = baseline;
    const { source } = acquisition(() => json(page([answer])));
    await source.load();
    answer = record('a', 'assistant', 'changed');
    await assert.rejects(source.verify(), kind('modified'));
  });
  await t.test('account context changes', async () => {
    let account = 'first';
    const { source } = acquisition(() => json(page([baseline])), { readAccount: () => account });
    await source.load();
    account = 'second';
    await assert.rejects(source.verify(), kind('modified'));
  });
  await t.test('generating reply', async () => {
    const { source } = acquisition(() => json(page([{ ...baseline, status: 'in_progress' }])));
    await assert.rejects(source.load(), kind('modified'));
  });
});

test('production pipeline stops before processing or formatting when older history is invalid', async () => {
  const { fetch } = simulated(url => json(url.searchParams.has('before') ? page([])
    : page([record('a', 'user', 'partial')], true, 'older')));
  const stages = [];
  await assert.rejects(exportConversation({
    chat, fetch, signal: signal(), options: defaults, readAccount: () => null,
    checkSource() {}, report: progress => stages.push(progress.stage),
  }), kind('history'));
  assert.deepEqual([...new Set(stages)], ['retrieving']);
});

const imageUrl = 'https://images.example.com/fixture.png';

function imageStream(signal) {
  let body;
  const response = new Response(new ReadableStream({
    start(controller) {
      body = controller;
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  }), { headers: { 'Content-Type': 'image/png' } });
  return { response, body };
}

function binarySource(fields) {
  const updates = [];
  const source = createAcquisition({
    chat, signal: signal(), checkSource() {}, readAccount: () => null,
    progress() {}, requestProgress: update => updates.push(update),
    fileTimeouts: { inactivity: 10, total: 60 }, timeout: 5,
    wait: async () => {}, ...fields,
  });
  return { source, updates };
}

const drainIO = () => new Promise(resolve => setImmediate(resolve));

test('authenticated image bytes renew the inactivity window while lookup keeps its request timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opened = deferred();
  let lookups = 0;
  const candidate = { locator: { kind: 'native', id: assetId }, category: 'created', kind: 'image' };
  const { source, updates } = binarySource({
    fetch: async (url, request) => {
      if (url.pathname === '/backend-api/files/download/' + assetId) {
        lookups++;
        assert.deepEqual([...url.searchParams], [['conversation_id', chat.id], ['inline', 'false']]);
        return json({ status: 'success', download_url:
          'https://chatgpt.com/backend-api/estuary/content?id=' + assetId + '&sig=fixture' });
      }
      assert.equal(url.pathname, '/backend-api/estuary/content');
      const stream = imageStream(request.signal);
      opened.resolve(stream.body);
      return stream.response;
    },
  });
  const result = source.nativeFile(candidate, () => {});
  const body = await opened.promise;
  await drainIO();
  for (const bytes of [png.subarray(0, 20), png.subarray(20, 40), png.subarray(40)]) {
    t.mock.timers.tick(8);
    body.enqueue(bytes);
    await drainIO();
  }
  body.close();
  assert.deepEqual(new Uint8Array(await (await result).arrayBuffer()), png);
  assert.equal(lookups, 1);
  assert.deepEqual(updates, [{ kind: 'fileMetadata', attempt: 1 }, { kind: 'fileBytes', attempt: 1 }]);
  t.mock.timers.tick(60);

  let pendingLookups = 0;
  const lookup = binarySource({
    fetch: async (_url, { signal }) => {
      pendingLookups++;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const outcome = assert.rejects(lookup.source.nativeFile(candidate, () => {}), kind('timeout'));
  for (let attempt = 0; attempt < 3; attempt++) {
    t.mock.timers.tick(5);
    await drainIO();
  }
  await outcome;
  assert.equal(pendingLookups, 3);
  assert.deepEqual(lookup.updates.filter(update => update.delay).map(update => update.reason), ['timeout', 'timeout']);
});

test('a stalled image retries from the beginning and ignores empty chunks as progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opened = deferred();
  let attempts = 0;
  const { source, updates } = binarySource({
    fetch: async (_url, { signal }) => {
      if (++attempts === 2) return new Response(png, { headers: { 'Content-Type': 'image/png' } });
      const stream = imageStream(signal);
      opened.resolve(stream.body);
      return stream.response;
    },
  });
  const image = source.publicImage(imageUrl, () => {});
  const body = await opened.promise;
  body.enqueue(png.subarray(0, 12));
  await drainIO();
  t.mock.timers.tick(8);
  body.enqueue(new Uint8Array());
  await drainIO();
  t.mock.timers.tick(3);
  assert.deepEqual(new Uint8Array(await (await image).arrayBuffer()), png);
  assert.equal(attempts, 2);
  assert.deepEqual(updates.filter(update => update.delay), [
    { kind: 'publicImage', attempt: 1, delay: 2000, reason: 'inactivity' },
  ]);
});

test('the image deadline bounds both progressing transfers and retry backoff', async t => {
  await t.test('progress cannot extend the total deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const opened = deferred();
    let attempts = 0;
    const { source, updates } = binarySource({
      fileTimeouts: { inactivity: 10, total: 20 },
      fetch: async (_url, { signal }) => {
        attempts++;
        const stream = imageStream(signal);
        opened.resolve(stream.body);
        return stream.response;
      },
    });
    const outcome = assert.rejects(source.publicImage(imageUrl, () => {}), kind('fileDeadline'));
    const body = await opened.promise;
    await drainIO();
    for (const bytes of [png.subarray(0, 12), png.subarray(12, 18)]) {
      t.mock.timers.tick(8);
      body.enqueue(bytes);
      await drainIO();
    }
    t.mock.timers.tick(4);
    await outcome;
    assert.equal(attempts, 1);
    assert.deepEqual(updates, [{ kind: 'publicImage', attempt: 1 }]);
  });
  await t.test('the deadline interrupts Retry-After before another request', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const entered = deferred();
    let attempts = 0;
    const { source, updates } = binarySource({
      fetch: async () => { attempts++; return status(429, { 'Retry-After': '7' }); },
      wait: (ms, signal) => {
        const waiting = pause(ms, signal);
        entered.resolve();
        return waiting;
      },
    });
    const outcome = assert.rejects(source.publicImage(imageUrl, () => {}), kind('fileDeadline'));
    await entered.promise;
    t.mock.timers.tick(60);
    await outcome;
    assert.equal(attempts, 1);
    assert.deepEqual(updates.filter(update => update.delay), [
      { kind: 'publicImage', attempt: 1, delay: 7000, status: 429 },
    ]);
  });
});

test('public access denials and ambiguous failures before headers skip retry', async () => {
  for (const code of [401, 403, 404]) {
    let attempts = 0;
    const { source, updates } = binarySource({ fetch: async () => { attempts++; return status(code); } });
    await assert.rejects(source.publicImage(imageUrl, () => {}), { status: code });
    assert.equal(attempts, 1);
    assert.deepEqual(updates, [{ kind: 'publicImage', attempt: 1 }]);
  }
  let attempts = 0;
  const { source, updates } = binarySource({
    fetch: async () => { attempts++; throw new TypeError('Browser fetch failed'); },
  });
  await assert.rejects(source.publicImage(imageUrl, () => {}), kind('network'));
  assert.equal(attempts, 1);
  assert.deepEqual(updates, [{ kind: 'publicImage', attempt: 1 }]);
});

test('a public image stream that fails after headers can still retry', async () => {
  let attempts = 0;
  const { source, updates } = binarySource({
    fetch: async () => {
      if (++attempts === 2) return new Response(png, { headers: { 'Content-Type': 'image/png' } });
      const body = new ReadableStream({ start(controller) { controller.error(new TypeError('Fixture stream reset')); } });
      return new Response(body, { headers: { 'Content-Type': 'image/png' } });
    },
  });
  assert.deepEqual(new Uint8Array(await (await source.publicImage(imageUrl, () => {})).arrayBuffer()), png);
  assert.equal(attempts, 2);
  assert.deepEqual(updates.filter(update => update.delay), [
    { kind: 'publicImage', attempt: 1, delay: 2000, reason: 'network' },
  ]);
});

test('sandbox acquisition binds the signed delivery to the authorized output', async t => {
  const locator = { kind: 'sandbox', messageId: 'assistant-message', path: '/mnt/data/Document.json' };
  const bytes = Uint8Array.of(123, 125);
  const attached = () => new Response(bytes, { headers: { 'Content-Type': 'application/json',
    'Content-Disposition': 'attachment; filename="Document.json"' } });
  const asset = url => 'https://chatgpt.com' + estuary + '?id=' + url + '&sig=fixture-only';
  const cases = [
    ['original JSON with disposition', () => sandboxMetadata(assetId), attached, true, true],
    ['original HTML with verified size and MIME',
      () => sandboxMetadata(assetId, { file_size_bytes: bytes.length, mime_type: 'text/html' }),
      () => new Response(bytes, { headers: { 'Content-Type': 'text/html' } }), true, true],
    ['zero bytes with authoritative metadata', () => sandboxMetadata(assetId, { file_size_bytes: 0 }),
      () => new Response(null), true, true],
    ['missing signature', () => sandboxMetadata(assetId, { download_url: 'https://chatgpt.com' + estuary + '?id=' + assetId }), attached],
    ['duplicate signature', () => sandboxMetadata(assetId, { download_url: asset(assetId) + '&sig=other' }), attached],
    ['foreign origin', () => sandboxMetadata(assetId, { download_url: 'https://example.com/download?sig=fixture' }), attached],
    ['wrong first-party delivery path',
      () => sandboxMetadata(assetId, { download_url: 'https://chatgpt.com/unrelated?id=' + assetId + '&sig=fixture' }), attached],
    ['wrong associated ID', () => sandboxMetadata(assetId, { metadata: { file_id: 'file_notmatching' } }), attached],
    ['invalid associated metadata', () => sandboxMetadata(assetId, { metadata: [] }), attached],
    ['failed metadata with a URL', () => sandboxMetadata(assetId, { status: 'error' }), attached],
    ['missing download metadata', () => json({ status: 'success' }), attached],
    ['expired execution environment', () => Response.json({ detail: 'ace_pod_expired' }, { status: 404 }), attached],
    ['missing library association', () => Response.json({ detail: 'Library file not found' }, { status: 404 }), attached],
    ['oversized metadata', () => sandboxMetadata(assetId, { file_size_bytes: 64 * 1024 * 1024 + 1 }), attached],
    ['unverified redirect', () => sandboxMetadata(assetId),
      () => Response.redirect('https://example.com/other', 302), true],
    ['login HTML', () => sandboxMetadata(assetId), () => new Response('<html>Sign in</html>',
      { headers: { 'Content-Type': 'text/html' } }), true],
    ['API JSON', () => sandboxMetadata(assetId), () => json({ detail: 'File not found' }), true],
    ['API text', () => sandboxMetadata(assetId), () => new Response('File not found'), true],
    ['partial content', () => sandboxMetadata(assetId), () => new Response(bytes,
      { status: 206, headers: { 'Content-Range': 'bytes 0-1/3', 'Content-Disposition': 'attachment' } }), true],
    ['truncated file', () => sandboxMetadata(assetId, { file_size_bytes: bytes.length + 1 }), attached, true],
    ['unverified empty response', () => sandboxMetadata(assetId), () => new Response(null), true],
  ];
  for (const [name, metadata, deliver, requestsBytes = false, saved = false] of cases) {
    await t.test(name, async () => {
      const { source, calls } = acquisition((url, request) => {
        if (url.pathname === root) return json(page([record('u', 'user', 'Write a document')]));
        if (url.pathname === sandboxRoute) {
          assert.deepEqual([...url.searchParams], [['message_id', locator.messageId], ['sandbox_path', locator.path]]);
          assert.equal(request.referrerPolicy, 'no-referrer');
          return metadata();
        }
        assert.equal(url.pathname, estuary);
        assert.equal(request.headers.get('Accept'), '*/*');
        return deliver();
      });
      await source.load();
      const result = source.sandboxFile(locator, () => {});
      if (saved) {
        const file = await result;
        assert.equal(file.name, 'Document.json');
        assert.deepEqual(new Uint8Array(await file.blob.arrayBuffer()), name.startsWith('zero') ? new Uint8Array() : bytes);
      } else await assert.rejects(result, error =>
        ['unavailable', 'denied', 'inaccessible', 'oversized'].includes(error.code));
      assert.deepEqual(calls.slice(2).map(value => value.split('?')[0]), [sandboxRoute, ...(requestsBytes ? [estuary] : [])]);
    });
  }

  const { source, calls } = acquisition(() => assert.fail('Invalid locators never reach the network'));
  for (const path of ['/mnt/data/../secret', '/mnt/data/%2Fother', '/mnt/data/a\\b', '/tmp/out.txt']) {
    await assert.rejects(source.sandboxFile({ ...locator, path }, () => {}), kind('unavailable'));
  }
  await assert.rejects(source.sandboxFile({ ...locator, messageId: 'wrong&path=' }, () => {}), kind('unavailable'));
  assert.equal(calls.length, 0);
});

test('cancellation propagates through both sandbox metadata and body reads', async t => {
  for (const waiting of ['metadata', 'body']) {
    await t.test(waiting, async () => {
      const controller = new AbortController();
      const entered = deferred();
      const { source, calls } = acquisition((url, options) => {
        if (url.pathname === root) return json(page([record('u', 'user', 'Create a file')]));
        if (url.pathname === sandboxRoute && waiting === 'metadata') {
          return new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
            entered.resolve();
          });
        }
        if (url.pathname === sandboxRoute) return sandboxMetadata(assetId);
        assert.equal(url.pathname, estuary);
        const stream = new ReadableStream({
          start(body) {
            options.signal.addEventListener('abort', () => body.error(options.signal.reason), { once: true });
            body.enqueue(Uint8Array.of(5));
          },
        });
        return new Response(stream);
      }, { signal: controller.signal });
      await source.load();
      const promise = source.sandboxFile({ kind: 'sandbox', messageId: 'assistant', path: '/mnt/data/file.zip' },
        size => { if (size) entered.resolve(); });
      await entered.promise;
      controller.abort();
      await assert.rejects(promise, { name: 'AbortError' });
      assert.deepEqual(calls.slice(2).map(value => value.split('?')[0]),
        [sandboxRoute, ...(waiting === 'body' ? [estuary] : [])]);
    });
  }
});
