// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAcquisition } from '../src/conversation/acquisition.ts';
import { normalize, select } from '../src/conversation/extraction.ts';
import { exportConversation } from '../src/export/pipeline.ts';
import { defaults } from '../src/shared/model.ts';
import {
  assetId, chat, deferred, estuary, json, legacy, page, png, record, root,
  sandboxMetadata, sandboxRoute, secondAssetId, session, signal, simulated, status,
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

test('six, twenty and one hundred pages preserve complete ordering and historical unfinished responses', async t => {
  for (const pages of [6, 20, 100]) {
    await t.test(String(pages), async () => {
      const records = Array.from({ length: pages * 49 }, (_, index) =>
        record('m' + index, index % 2 === 0 ? 'user' : 'assistant', 'line ' + index));
      const unfinished = ((pages - 6) * 49 | 1) + 2;
      records[unfinished].status = 'streaming';
      records[unfinished + 2].status = 'pending';
      records[unfinished + 2].metadata = { is_visually_hidden_from_conversation: true };
      const current_node = records.at(-1).id;
      const { source, calls, counts } = acquisition(request => {
        const cursor = request.searchParams.get('before');
        const index = cursor === null ? pages - 1 : Number(cursor);
        assert.equal(request.searchParams.get('num_turns'), '25');
        assert.equal(request.pathname, cursor === null ? root : root + '/messages');
        return json(page(records.slice(index * 49, (index + 1) * 49), index > 0,
          index > 0 ? String(index - 1) : null, { current_node, conversation_id: chat.id }));
      });
      const normalized = await normalize(await source.load(), signal());
      assert.deepEqual(normalized.exchanges.flatMap(({ user, assistants }) =>
        [user, ...assistants].map(message => message.parts[0].text)),
      records.filter(record => !record.metadata?.is_visually_hidden_from_conversation)
        .map(record => record.content.parts[0]));
      assert.deepEqual(normalized.exchanges[24].assistants.map(message => message.parts[0].text), ['line 49']);
      assert.deepEqual(counts, Array.from({ length: pages }, (_, index) => [index + 1, (index + 1) * 49]));
      await source.verify();
      assert.equal(calls.length, pages + 3);
    });
  }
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

test('a conflicting overlapping record fails before the older page is counted', async () => {
  const first = page([record('overlap', 'assistant', 'Original')], true, 'before-overlap');
  const older = page([record('question', 'user', 'Question'), record('overlap', 'assistant', 'Conflict')]);
  const { source, calls, counts } = acquisition(request => json(request.searchParams.has('before') ? older : first));
  await assert.rejects(source.load(), kind('history'));
  assert.equal(calls.length, 3);
  assert.deepEqual(counts, [[1, 1]]);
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

test('inactivity retries, but cancellation aborts active requests and backoff', async t => {
  const abortable = signal => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  await t.test('stalls before headers exhaust three attempts', async () => {
    const { source, pauses, calls } = acquisition((_url, { signal }) => abortable(signal), { inactivity: 5 });
    await assert.rejects(source.load(), kind('inactivity'));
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

test('generation checks use the active response boundary across pages and trees', async t => {
  const prompt = record('prompt', 'user', 'Question');
  const reasoning = record('reason', 'assistant', 'internal', {
    channel: 'analysis', status: 'pending', metadata: { is_visually_hidden_from_conversation: true },
  });
  const answer = record('answer', 'assistant', 'Saved answer', { status: 'finished_successfully' });
  await t.test('older page can still belong to the unresolved current response', async () => {
    const { source } = acquisition(request => json(request.searchParams.has('before')
      ? page([prompt, reasoning]) : page([record('tool', 'tool', 'internal')], true, 'before-tool')));
    await assert.rejects(source.load(), kind('modified'));
  });
  await t.test('a completed segment that does not end the turn cannot settle remaining work', async () => {
    const { source } = acquisition(() => json(page([prompt, reasoning, { ...answer, end_turn: false }])));
    await assert.rejects(source.load(), kind('modified'));
  });
  await t.test('a later settled response leaves earlier hidden work and interrupted content historical', async () => {
    const partial = record('partial', 'assistant', 'Partial answer', {
      status: 'in_progress', metadata: { finish_details: { type: 'interrupted' } },
    });
    const { source } = acquisition(() => json(page([prompt, reasoning, partial, answer])));
    const result = await normalize(await source.load(), signal());
    assert.deepEqual(result.exchanges[0].assistants.map(message => message.parts[0].text),
      ['Partial answer', 'Saved answer']);
    await source.verify();
  });
  await t.test('a saved interruption settles the most recent response', async () => {
    const partial = record('partial', 'assistant', 'Partial answer', {
      status: 'streaming', metadata: { finish_details: { type: 'interrupted' } },
    });
    const { source } = acquisition(() => json(page([prompt, reasoning, partial])));
    const result = await normalize(await source.load(), signal());
    assert.equal(result.exchanges[0].assistants[0].parts[0].text, 'Partial answer');
  });
  await t.test('a tree checks the active branch and ignores unfinished sibling branches', async () => {
    const tree = {
      current_node: 'final-node',
      mapping: {
        prompt: { parent: null, message: prompt },
        'reason-node': { parent: 'prompt', message: reasoning },
        'final-node': { parent: 'reason-node', message: answer },
        inactive: { parent: 'prompt', message: record('inactive', 'assistant', 'Unused', { status: 'streaming' }) },
      },
    };
    const { source } = acquisition(() => json(tree));
    assert.equal((await normalize(await source.load(), signal())).exchanges[0].assistants[0].parts[0].text,
      'Saved answer');
    await source.verify();
    tree.current_node = 'reason-node';
    await assert.rejects(source.load(), kind('modified'));
  });
});

test('snapshot fields agree where supplied and final verification compares structured content', async t => {
  const stable = { current_node: 'answer', conversation_id: chat.id, update_time: 20, title: 'Saved' };
  const question = record('question', 'user', 'Question', { metadata: { attachments: [{ id: assetId, name: 'notes.txt' }] } });
  const answer = record('answer', 'assistant', 'Saved answer', { status: 'finished_successfully', metadata: {
    content_references: [{ type: 'file', id: secondAssetId, name: 'output.txt' }],
    model_dil_v2: { fallbackMarkdown: 'Chart', appData: { first: 1, second: 2 } },
  } });
  function reorder(value) {
    if (Array.isArray(value)) return value.map(reorder);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reorder(item)]));
  }
  await t.test('accepts reordered object keys and absent optional fields on older pages', async () => {
    let verify = false;
    const { source } = acquisition(request => json(request.searchParams.has('before') ? page([question])
      : (verify ? reorder : value => value)(page([answer], true, 'cursor', stable))));
    await source.load();
    verify = true;
    await source.verify();
  });
  for (const [name, change] of Object.entries({
    revision: value => { value.update_time++; },
    title: value => { value.title = 'Renamed'; },
    conversation: value => { value.conversation_id = 'different-conversation'; },
    ordering: value => { value.messages.reverse(); },
    attachment: value => { value.messages[0].metadata.attachments[0].id = secondAssetId; },
    association: value => { value.messages[1].metadata.content_references[0].id = assetId; },
    presentation: value => { value.messages[1].metadata.model_dil_v2.appData.second++; },
    visibility: value => { value.messages[1].metadata.is_thinking_preamble_message = true; },
    completion: value => { value.messages[1].metadata.finish_details = { type: 'interrupted' }; },
  })) {
    await t.test(name, async () => {
      const current = structuredClone(page([question, answer], false, null, stable));
      const { source } = acquisition(() => json(current));
      await source.load();
      change(current);
      await assert.rejects(source.verify(), kind('modified'));
    });
  }
  await t.test('ambiguous revision mismatch on an older page fails safely', async () => {
    const { source } = acquisition(request => json(request.searchParams.has('before')
      ? page([question], false, null, { update_time: 19 }) : page([answer], true, 'cursor', stable)));
    await assert.rejects(source.load(), kind('modified'));
  });
  await t.test('tree verification checks content before the former tail comparison window', async () => {
    const mapping = Object.fromEntries(Array.from({ length: 55 }, (_, index) =>
      ['node-' + index, { parent: index > 0 ? 'node-' + (index - 1) : null,
        message: record('m' + index, 'user', 'Earlier message') }]));
    const { source } = acquisition(() => json({ current_node: 'node-54', mapping }));
    await source.load();
    mapping['node-0'].message.content.parts[0] = 'Edited';
    await assert.rejects(source.verify(), kind('modified'));
  });
});

test('verification checks session identity and permits token renewal for the same user', async t => {
  for (const [name, initialUser, updatedUser, accepted] of [
    ['renewal', { id: 'same-user' }, { id: 'same-user' }, true],
    ['different user', { id: 'same-user' }, { id: 'other-user' }, false],
    ['ambiguous renewal', undefined, undefined, false],
  ]) {
    await t.test(name, async () => {
      let verify = false;
      const { source } = acquisition(() => assert.fail('Injected fetch handles all requests'), {
        fetch: async request => request.pathname === session
          ? json({ accessToken: verify ? 'renewed-token' : 'original-token', user: verify ? updatedUser : initialUser })
          : json(page([record('u', 'user', 'Question')])),
      });
      await source.load();
      verify = true;
      if (accepted) await source.verify();
      else await assert.rejects(source.verify(), kind('modified'));
    });
  }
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
    wait: async () => {}, ...fields,
  });
  return { source, updates };
}

const drainIO = () => new Promise(resolve => setImmediate(resolve));

function streamedJson() {
  let body;
  let cancelled = 0;
  const response = new Response(new ReadableStream({
    start(controller) { body = controller; },
    cancel() { cancelled++; },
  }), { headers: { 'Content-Type': 'application/json' } });
  return { response, body, get cancelled() { return cancelled; } };
}

test('JSON headers and bytes renew inactivity and decode split UTF-8 past the former deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const headers = deferred();
  const stream = streamedJson();
  const { source, calls, counts } = acquisition(() => headers.promise);
  const loading = source.load();
  await drainIO();
  t.mock.timers.tick(110_000);
  headers.resolve(stream.response);
  await drainIO();
  const bytes = new TextEncoder().encode(JSON.stringify(page([record('u', 'user', 'Write 🌍')], false, null,
    { title: 'UTF-8' })));
  const split = bytes.indexOf(0xf0);
  assert.ok(split >= 0);
  for (const chunk of [bytes.subarray(0, split + 1), bytes.subarray(split + 1, split + 3), bytes.subarray(split + 3)]) {
    t.mock.timers.tick(110_000);
    stream.body.enqueue(chunk);
    await drainIO();
    assert.deepEqual(counts, []);
  }
  stream.body.close();
  const result = await normalize(await loading, signal());
  assert.equal(result.exchanges[0].user.parts[0].text, 'Write 🌍');
  assert.equal(result.title, 'UTF-8');
  assert.deepEqual(counts, [[1, 1]]);
  assert.equal(calls.length, 2);
  assert.equal(stream.response.body.locked, false);
  t.mock.timers.tick(120_000);
  assert.equal(stream.cancelled, 0);
});

test('a partial historical JSON page is discarded and retried at the same cursor', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stream = streamedJson();
  let attempts = 0;
  const { source, counts, pauses, calls, activity } = acquisition(request => {
    if (!request.searchParams.has('before')) return json(page([record('a', 'assistant', 'Answer')], true, 'older'));
    assert.equal(request.searchParams.get('before'), 'older');
    if (++attempts === 1) return stream.response;
    return json(page([record('u', 'user', 'Question')]));
  });
  const loading = source.load();
  await drainIO();
  stream.body.enqueue(new TextEncoder().encode('{"messages":['));
  await drainIO();
  t.mock.timers.tick(110_000);
  stream.body.enqueue(new Uint8Array());
  await drainIO();
  assert.deepEqual(counts, [[1, 1]]);
  t.mock.timers.tick(10_000);
  const result = await normalize(await loading, signal());
  assert.equal(result.exchanges[0].user.parts[0].text, 'Question');
  assert.equal(result.exchanges[0].assistants[0].parts[0].text, 'Answer');
  assert.deepEqual(counts, [[1, 1], [2, 2]]);
  assert.deepEqual(pauses, [2000]);
  assert.equal(calls.at(-1), calls.at(-2));
  assert.deepEqual(activity.filter(update => update?.delay),
    [{ kind: 'older', attempt: 1, delay: 2000, reason: 'inactivity' }]);
  assert.equal(stream.cancelled, 1);
  assert.equal(stream.response.body.locked, false);
});

test('cancellation interrupts an older JSON body without counting or retrying it', async () => {
  const cancel = new AbortController();
  const entered = deferred();
  const stream = streamedJson();
  const { source, calls, counts, pauses } = acquisition(request => {
    if (!request.searchParams.has('before')) return json(page([record('a', 'assistant', 'Answer')], true, 'older'));
    entered.resolve();
    stream.body.enqueue(new TextEncoder().encode('{"messages":['));
    return stream.response;
  }, { signal: cancel.signal });
  const loading = source.load();
  await entered.promise;
  await drainIO();
  assert.equal(stream.response.body.locked, true);
  cancel.abort();
  await assert.rejects(loading, { name: 'AbortError' });
  assert.equal(stream.response.body.locked, false);
  assert.equal(stream.cancelled, 1);
  assert.equal(calls.length, 3);
  assert.deepEqual(pauses, []);
  assert.deepEqual(counts, [[1, 1]]);
});

test('authenticated image bytes and metadata requests use the same inactivity window', async t => {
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
    t.mock.timers.tick(110_000);
    body.enqueue(bytes);
    await drainIO();
  }
  body.close();
  assert.deepEqual(new Uint8Array(await (await result).arrayBuffer()), png);
  assert.equal(lookups, 1);
  assert.deepEqual(updates, [{ kind: 'fileMetadata', attempt: 1 }, { kind: 'fileBytes', attempt: 1 }]);
  t.mock.timers.tick(300_000);

  let pendingLookups = 0;
  const lookup = binarySource({
    fetch: async (_url, { signal }) => {
      pendingLookups++;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const outcome = assert.rejects(lookup.source.nativeFile(candidate, () => {}), kind('inactivity'));
  for (let attempt = 0; attempt < 3; attempt++) {
    t.mock.timers.tick(120_000);
    await drainIO();
  }
  await outcome;
  assert.equal(pendingLookups, 3);
  assert.deepEqual(lookup.updates.filter(update => update.delay).map(update => update.reason), ['inactivity', 'inactivity']);
});

test('a stalled image retries from the beginning and ignores empty chunks as progress', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opened = deferred();
  let attempts = 0;
  const { source, updates } = binarySource({
    inactivity: 10,
    fetch: async (_url, { signal }) => {
      if (++attempts === 2) return new Response(png, { headers: { 'Content-Type': 'image/png' } });
      const stream = imageStream(signal);
      opened.resolve(stream.body);
      return stream.response;
    },
  });
  const reservations = [];
  const image = source.publicImage(imageUrl, bytes => reservations.push(bytes));
  const body = await opened.promise;
  body.enqueue(png.subarray(0, 12));
  await drainIO();
  t.mock.timers.tick(8);
  body.enqueue(new Uint8Array());
  await drainIO();
  t.mock.timers.tick(3);
  assert.deepEqual(new Uint8Array(await (await image).arrayBuffer()), png);
  assert.equal(attempts, 2);
  assert.deepEqual(reservations, [0, 12, 0, 0, png.length]);
  assert.deepEqual(updates.filter(update => update.delay), [
    { kind: 'publicImage', attempt: 1, delay: 2000, reason: 'inactivity' },
  ]);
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
