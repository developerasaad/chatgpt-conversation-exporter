// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createCoordinator } from '../src/background/controller.ts';
import { createFileHost } from '../src/offscreen/file-host.ts';
import { defaults } from '../src/shared/model.ts';
import { display, storedJob } from '../src/shared/protocol.ts';
import { deferred, json, page, record, simulated, url } from './fixtures.mjs';

const extensionId = 'test-extension';
const popupUrl = 'chrome-extension://' + extensionId + '/popup/index.html';
const objectUrl = 'blob:chrome-extension://' + extensionId + '/file-id';
const nextObjectUrl = 'blob:chrome-extension://' + extensionId + '/next-file-id';
const popupSender = { id: extensionId, url: popupUrl };
const workerSender = { id: extensionId, url: 'chrome-extension://' + extensionId + '/background/service-worker.js' };
const source = { tabId: 5, url, documentId: 'source-document' };
const sourceSender = {
  id: extensionId, url, tab: { id: source.tabId }, frameId: 0, documentId: source.documentId,
  documentLifecycle: 'active', origin: 'https://chatgpt.com',
};
const id = 'f3e809ce-7e21-46bf-bd05-f3f395bcfc6b';
const nextId = 'e17f7e64-6e27-4f61-ac44-09fe7a3fddee';
const nextUrl = 'https://chatgpt.com/c/other';
const content = 'conversation bytes';
const file = {
  size: content.length, name: 'Test conversation.txt', exchanges: 1, messages: 2, files: 0,
  warnings: { unsupported: 0, missing: 0, oversized: 0, placement: 0, rendition: 0, preview: 0 },
};
const freshBlob = () => new Blob([content], { type: 'text/plain' });
const turn = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  const memory = {
    job: undefined, preferences: undefined, item: undefined, running: false, injected: 0, closed: 0,
    downloaded: [], stopped: 0, revoked: [], storedBlobs: 0, browserCancels: [],
    tab: { url, active: true, discarded: false },
  };
  const offscreen = createFileHost(extensionId, blob => {
    assert.ok(blob instanceof Blob);
    memory.storedBlobs++;
    return memory.storedBlobs === 1 ? objectUrl : nextObjectUrl;
  }, url => memory.revoked.push(url));
  const platform = {
    extensionId, popupUrl,
    async load() { return structuredClone(memory.job); },
    async save(job) { memory.job = structuredClone(job); },
    async remember(options) { memory.preferences = structuredClone(options); },
    async tab() { return memory.tab; },
    async inject(tab) {
      assert.equal(tab, source.tabId);
      memory.injected++;
      return source.documentId;
    },
    async tellSource(binding, message) {
      assert.deepEqual(binding, source);
      if (message.kind === 'start') {
        assert.equal(message.url, source.url);
        assert.equal(message.id, id);
        memory.running = true;
        return { ok: true };
      }
      if (message.kind === 'probe') return { running: memory.running };
      if (message.kind === 'stop') {
        memory.stopped++;
        memory.running = false;
        return { ok: true };
      }
      assert.fail('Unknown source message');
    },
    async openFile(id, source, size) {
      const reply = offscreen.receive({ target: 'file', kind: 'arm', id, source, size }, workerSender);
      if (!reply?.ok) throw new Error('Arm failure');
    },
    async fileUrl(id) {
      return offscreen.receive({ target: 'file', kind: 'lookup', id }, workerSender)?.url;
    },
    async closeFile() {
      memory.closed++;
      offscreen.release();
    },
    async download(url, filename) {
      memory.downloaded.push({ url, filename });
      const id = 16 + memory.downloaded.length;
      memory.item = { id, url, state: 'in_progress' };
      return id;
    },
    async findDownload(query) {
      const item = memory.item;
      if (!item || ('id' in query ? item.id !== query.id : item.url !== query.url)) return;
      return item;
    },
    async cancelDownload(id) {
      memory.browserCancels.push(id);
      if (memory.item?.state === 'in_progress') {
        memory.item = { ...memory.item, state: 'interrupted', error: 'USER_CANCELED' };
      }
    },
    newId: () => id,
  };

  function create() {
    const coordinator = createCoordinator(platform);
    const send = (sender, kind, payload = {}) =>
      coordinator.message({ target: 'worker', kind, ...(sender.tab ? { url: sender.url } : {}), ...payload }, sender);
    const start = (payload = {}) => send(popupSender, 'start', { tabId: source.tabId, options: defaults, ...payload });
    const update = (stage, payload = {}, sender = sourceSender, job = id) =>
      send(sender, 'progress', { id: job, progress: { stage, ...payload } });
    async function advance() {
      assert.deepEqual(await update('retrieving', { pages: 1, records: 2 }), { ok: true });
      assert.deepEqual(await update('processing'), { ok: true });
      assert.deepEqual(await update('formatting'), { ok: true });
    }
    async function prepare(info = file) {
      assert.deepEqual(await send(sourceSender, 'prepare', { id, file: info }), { ok: true });
      assert.deepEqual(offscreen.receive({
        target: 'file', kind: 'store', id, url, blob: structuredClone(freshBlob()),
      }, sourceSender), { ok: true });
    }
    const commit = () => send(sourceSender, 'commit', { id });
    async function status() {
      const reply = await send(popupSender, 'status');
      assert.deepEqual(reply, { ok: true });
      const job = storedJob(memory.job);
      return { ...reply, job: job ? display(job) : null };
    }
    const cancel = () => send(popupSender, 'cancel', { id });
    return { coordinator, start, update, advance, prepare, commit, status, send, cancel };
  }
  return { memory, offscreen, platform, create };
}

test('one job across tabs, source and option validation, and preferences on valid start only', async () => {
  const { memory, create } = setup();
  const api = create();
  assert.deepEqual(await api.start({ options: { ...defaults, files: 'false' } }), { ok: false, error: 'options' });
  assert.equal(memory.preferences, undefined);
  memory.tab = { url: 'https://example.test', active: true };
  assert.deepEqual(await api.start(), { ok: false, error: 'unsupported' });
  assert.equal(memory.injected, 0);
  memory.tab = { url, active: true };
  const [first, second] = await Promise.all([api.start(), api.start({ tabId: 6 })]);
  assert.deepEqual(first, { ok: true });
  assert.deepEqual(second, { ok: false, error: 'busy' });
  assert.equal(memory.injected, 1);
  assert.deepEqual(memory.preferences, defaults);
  assert.equal((await api.status()).job.state.stage, 'validating');
});

test('valid file preferences and the source start message use the same selection snapshot', async () => {
  const { memory, platform, create } = setup();
  const entered = deferred();
  const release = deferred();
  const originalTab = platform.tab;
  platform.tab = async () => {
    entered.resolve();
    await release.promise;
    return originalTab();
  };
  const originalTell = platform.tellSource;
  platform.tellSource = async (binding, message) => {
    if (message.kind === 'start') assert.deepEqual(message.options, memory.preferences);
    return originalTell(binding, message);
  };
  const files = { ...defaults.files, created: true };
  const started = create().start({ options: { ...defaults, files } });
  await entered.promise;
  files.created = false;
  files.attachments = true;
  release.resolve();
  assert.deepEqual(await started, { ok: true });
  assert.deepEqual(memory.preferences, { ...defaults, files: { ...defaults.files, created: true } });
  assert.equal(memory.job.state.stage, 'validating');
});

test('worker ignores foreign senders and stale IDs, and validates stage transitions and payloads', async () => {
  const { memory, create } = setup();
  const api = create();
  await api.start();
  assert.equal(api.coordinator.message({ target: 'worker', kind: 'status' }, { ...popupSender, id: 'foreign' }), undefined);
  assert.deepEqual(await api.update('formatting'), { ok: false, error: 'options' });
  assert.deepEqual(await api.update('retrieving', { pages: 1, records: 2 },
    { ...sourceSender, documentId: 'different-document' }), { ok: false, error: 'interrupted' });
  assert.deepEqual(await api.update('retrieving', { pages: 1, records: 2 },
    { ...sourceSender, frameId: 1 }), { ok: false, error: 'interrupted' });
  assert.deepEqual(await api.update('retrieving', { pages: 1, records: 2 },
    { ...sourceSender, documentLifecycle: 'cached' }), { ok: false, error: 'interrupted' });
  assert.deepEqual(await api.update('retrieving', { pages: 1, records: 2 },
    { ...sourceSender, origin: 'https://example.test' }), { ok: false, error: 'interrupted' });
  assert.deepEqual(await api.send(sourceSender, 'failed', { id, url: nextUrl, error: 'changed' }),
    { ok: false, error: 'interrupted' });
  assert.deepEqual(await api.update('retrieving', { pages: 1, records: 2 }, sourceSender,
    'e17f7e64-6e27-4f61-ac44-09fe7a3fddee'), { ok: false, error: 'interrupted' });
  assert.deepEqual(await api.update('retrieving', { pages: -1, records: 2 }), { ok: false, error: 'options' });
  assert.deepEqual(await api.update('retrieving', { pages: 1, records: 2, token: 'ignored' }), { ok: true });
  assert.deepEqual(await api.update('retrieving', { pages: 0, records: 1 }), { ok: false, error: 'options' });
  assert.equal(memory.job.state.records, 2);
  assert.doesNotMatch(JSON.stringify(memory.job), /token|ignored/);
});

test('file progress must settle before formatting and the result must agree with its file counts', async () => {
  const { memory, create } = setup();
  const api = create();
  await api.start();
  await api.update('retrieving', { pages: 1, records: 2 });
  await api.update('processing');
  const invalid = { ok: false, error: 'options' };
  assert.deepEqual(await api.update('images', { done: 0, total: 2 }), invalid);
  assert.deepEqual(await api.update('files', { done: 0, total: 2, request: { kind: 'image', attempt: 1 } }), invalid);
  assert.deepEqual(await api.update('files', { done: 3, total: 2 }), invalid);
  assert.deepEqual(await api.update('files', { done: 0, total: 2 }), { ok: true });
  assert.deepEqual(await api.update('formatting'), invalid);
  assert.deepEqual(await api.update('files', { done: 1, total: 2,
    request: { kind: 'fileBytes', attempt: 2 },
  }), { ok: true });
  assert.deepEqual(await api.update('files', { done: 2, total: 3 }), invalid);
  assert.deepEqual(await api.update('files', { done: 2, total: 2 }), { ok: true });
  assert.deepEqual(await api.update('formatting', { packaging: true }), { ok: true });
  for (const info of [
    { ...file, files: 1 }, { ...file, files: -1 }, { ...file, name: 'Example.zip' },
    { ...file, warnings: { ...file.warnings, oversized: 1 } },
  ]) {
    assert.deepEqual(await api.send(sourceSender, 'prepare', { id, file: info }), { ok: false, error: 'file' });
  }
  const zip = { ...file, name: 'Example.zip', files: 1, warnings: { ...file.warnings, missing: 1 } };
  await api.prepare(zip);
  assert.deepEqual(memory.job.file, zip);
});

test('a worker wake interrupts stale jobs with older file and image protocols', async () => {
  for (const old of [
    { schema: 2, state: { stage: 'files', done: 2, total: 5 } },
    { state: { stage: 'images', done: 2, total: 5 } },
  ]) {
    const { memory, create, platform } = setup();
    memory.job = { id, source, ...old };
    platform.tellSource = () => assert.fail('An obsolete source job should never be resumed');
    assert.deepEqual((await create().status()).job.state, { stage: 'failed', error: 'interrupted' });
    assert.deepEqual(memory.job.state, { stage: 'failed', error: 'interrupted' });
    assert.equal(memory.downloaded.length, 0);
  }
});

test('offscreen host accepts the Blob only from the armed document and job, then releases it', () => {
  const { memory, offscreen } = setup();
  const arm = { target: 'file', kind: 'arm', id, source, size: file.size };
  assert.equal(offscreen.receive(arm, sourceSender), undefined);
  assert.equal(offscreen.receive(arm, popupSender), undefined);
  assert.deepEqual(offscreen.receive(arm, workerSender), { ok: true });
  const store = { target: 'file', kind: 'store', id, url, blob: freshBlob() };
  assert.deepEqual(offscreen.receive(store, workerSender), { ok: false });
  assert.deepEqual(offscreen.receive({ ...store, blob: new Blob() }, sourceSender), { ok: false });
  assert.deepEqual(offscreen.receive({ ...store, url: nextUrl }, sourceSender), { ok: false });
  assert.deepEqual(offscreen.receive(store, { ...sourceSender, origin: 'https://example.test' }), { ok: false });
  assert.deepEqual(offscreen.receive(store, sourceSender), { ok: true });
  assert.deepEqual(offscreen.receive(store, sourceSender), { ok: false });
  assert.equal(memory.storedBlobs, 1);
  offscreen.release();
  offscreen.release();
  assert.deepEqual(memory.revoked, [objectUrl]);
});

test('handoff is exactly once, and real completion reconciles after a wake with warnings and actual filename', async () => {
  const { memory, create } = setup();
  const api = create();
  await api.start();
  await api.advance();
  await api.prepare({ ...file, warnings: { ...file.warnings, missing: 1 }, raw: content, credential: 'discard me' });
  assert.deepEqual(await api.commit(), { ok: true });
  assert.deepEqual(await api.commit(), { ok: false, error: 'interrupted' });
  assert.equal((await api.status()).job.state.stage, 'downloading');
  assert.deepEqual(memory.downloaded, [{ url: objectUrl, filename: file.name }]);
  assert.deepEqual(memory.revoked, []);
  assert.doesNotMatch(JSON.stringify(await api.status()), /blob:|chrome-extension:|documentId|test-conversation/);
  assert.doesNotMatch(JSON.stringify(memory.job), /credential|discard me|conversation bytes|test-token/);
  memory.item = { ...memory.item, state: 'complete', filename: '/private/downloads/Test conversation (1).txt' };
  memory.running = false;
  const reopened = create();
  const result = (await reopened.status()).job;
  assert.deepEqual(result.state, { stage: 'warnings' });
  assert.equal(result.file.name, 'Test conversation (1).txt');
  assert.deepEqual(memory.revoked, [objectUrl]);
  assert.doesNotMatch(JSON.stringify(memory.job), /blob:|\/private\/downloads/);
  await reopened.send(popupSender, 'dismiss', { id });
  assert.equal((await reopened.status()).job, null);
});

test('a fast browser completion after launch is observed even if no download event is delivered', async () => {
  const { memory, platform, create } = setup();
  const download = platform.download;
  platform.download = async (...args) => {
    const id = await download(...args);
    memory.item.state = 'complete';
    return id;
  };
  const api = create();
  await api.start();
  await api.advance();
  await api.prepare();
  await api.commit();
  assert.equal((await api.status()).job.state.stage, 'completed');
  assert.deepEqual(memory.revoked, [objectUrl]);
});

test('cancellation before initiation releases the file and prevents any browser request', async t => {
  await t.test('prepared file', async () => {
    const { memory, create } = setup();
    const api = create();
    await api.start();
    await api.advance();
    await api.prepare();
    await api.cancel();
    assert.equal((await api.status()).job.state.stage, 'cancelled');
    await api.commit();
    assert.equal(memory.downloaded.length, 0);
    assert.equal(memory.stopped, 1);
    assert.deepEqual(memory.revoked, [objectUrl]);
  });
  await t.test('cancel during commit before browser initiation', async () => {
    const { memory, platform, create } = setup();
    const committing = deferred();
    const resume = deferred();
    const lookup = platform.fileUrl;
    platform.fileUrl = async id => {
      committing.resolve();
      await resume.promise;
      return lookup(id);
    };
    const api = create();
    await api.start();
    await api.advance();
    await api.prepare();
    const commit = api.commit();
    await committing.promise;
    const cancelling = api.cancel();
    resume.resolve();
    await Promise.all([commit, cancelling]);
    assert.equal((await api.status()).job.state.stage, 'cancelled');
    assert.deepEqual(memory.downloaded, []);
  });
});

test('browser cancellation uses the final download state, including a completion race', async t => {
  for (const completes of [false, true]) {
    await t.test(completes ? 'completion wins' : 'cancellation wins', async () => {
      const { memory, platform, create } = setup();
      const api = create();
      await api.start();
      await api.advance();
      await api.prepare();
      await api.commit();
      await api.status();
      if (completes) {
        platform.cancelDownload = async id => {
          memory.browserCancels.push(id);
          memory.item = { ...memory.item, state: 'complete' };
          throw new Error('Already finished');
        };
      }
      await api.cancel();
      assert.deepEqual(memory.browserCancels, [17]);
      assert.equal((await api.status()).job.state.stage, completes ? 'completed' : 'cancelled');
      assert.deepEqual(memory.revoked, [objectUrl]);
    });
  }
});

test('waiting for the browser ID preserves the file and acts on cancellation when the ID arrives', async () => {
  const { memory, platform, create } = setup();
  const completion = deferred();
  platform.download = async (url, filename) => {
    memory.downloaded.push({ url, filename });
    const id = await completion.promise;
    memory.item = { id, url, state: 'in_progress' };
    return id;
  };
  const api = create();
  await api.start();
  await api.advance();
  await api.prepare();
  await api.commit();
  await api.cancel();
  assert.deepEqual((await api.status()).job.state, { stage: 'downloading', cancelling: true });
  assert.deepEqual(memory.revoked, []);
  completion.resolve(17);
  await api.coordinator.downloadChanged(17, objectUrl);
  assert.equal((await api.status()).job.state.stage, 'cancelled');
  assert.deepEqual(memory.browserCancels, [17]);
  assert.deepEqual(memory.revoked, [objectUrl]);
});

test('a suspended worker recovers the download by object URL before the ID was persisted', async () => {
  const { memory, platform, create } = setup();
  platform.download = (url, filename) => {
    memory.downloaded.push({ url, filename });
    memory.item = { id: 18, url, state: 'in_progress' };
    return new Promise(() => {});
  };
  const api = create();
  await api.start();
  await api.advance();
  await api.prepare();
  await api.commit();
  assert.equal(memory.job.state.browserId, undefined);
  const awake = create();
  assert.equal((await awake.status()).job.state.stage, 'downloading');
  assert.equal(memory.job.state.browserId, 18);
  memory.item.state = 'complete';
  await awake.coordinator.downloadChanged(18);
  assert.equal((await awake.status()).job.state.stage, 'completed');
  assert.equal(memory.downloaded.length, 1);
});

test('worker wake distinguishes a valid active source from an orphaned job', async () => {
  const { memory, create } = setup();
  const api = create();
  await api.start();
  await api.update('retrieving', { pages: 3, records: 60 });
  const awake = create();
  assert.deepEqual((await awake.status()).job.state, { stage: 'retrieving', pages: 3, records: 60 });
  memory.running = false;
  const orphan = create();
  assert.deepEqual((await orphan.status()).job.state, { stage: 'failed', error: 'interrupted' });
  assert.equal(memory.downloaded.length, 0);
});

test('a cold navigation event interrupts the restored source job', async () => {
  const { create } = setup();
  await create().start();
  const awake = create();
  await awake.coordinator.sourceChanged(source.tabId);
  assert.deepEqual((await awake.status()).job.state, { stage: 'failed', error: 'changed' });
});

test('navigation interrupts before handoff, while closing the source after handoff preserves the download', async t => {
  for (const committed of [false, true]) {
    await t.test(committed ? 'after handoff' : 'before handoff', async () => {
      const { memory, create } = setup();
      const api = create();
      await api.start();
      await api.advance();
      await api.prepare();
      if (committed) await api.commit();
      await api.coordinator.sourceChanged(source.tabId, url);
      await api.coordinator.sourceChanged(source.tabId);
      assert.equal((await api.status()).job.state.stage, committed ? 'downloading' : 'failed');
      assert.equal(memory.downloaded.length, committed ? 1 : 0);
      if (committed) {
        assert.deepEqual(memory.revoked, []);
        memory.item.state = 'complete';
        await api.coordinator.downloadChanged(17);
        assert.equal((await api.status()).job.state.stage, 'completed');
      }
      assert.deepEqual(memory.revoked, [objectUrl]);
    });
  }
});

test('browser rejection and interruption fail the job and clean up resources', async t => {
  for (const rejected of [false, true]) {
    await t.test(rejected ? 'rejected' : 'interrupted', async () => {
      const { memory, platform, create } = setup();
      if (rejected) platform.download = async () => { throw new Error('Chrome denied request'); };
      const api = create();
      await api.start();
      await api.advance();
      await api.prepare();
      await api.commit();
      await api.status();
      if (!rejected) {
        memory.item = { ...memory.item, state: 'interrupted', error: 'FILE_FAILED' };
        await api.coordinator.downloadChanged(17);
      }
      assert.deepEqual((await api.status()).job.state, { stage: 'failed', error: 'download' });
      assert.deepEqual(memory.revoked, [objectUrl]);
    });
  }
});

test('the injected source exports across SPA navigation, cancellation and tab changes', { timeout: 30_000 }, async t => {
  const { build } = await import('esbuild');
  const { fileURLToPath } = await import('node:url');
  const { JSDOM } = await import('jsdom');
  const { outputFiles: [bundle] } = await build({
    entryPoints: [fileURLToPath(new URL('../src/content/entry.ts', import.meta.url))],
    bundle: true, write: false, platform: 'browser', format: 'iife', target: 'chrome148',
  });
  const { memory, platform, create, offscreen } = setup();
  const api = create();
  const documents = new Map();
  const runs = new Map();
  let sequence = 0;
  let activeTab = source.tabId;
  platform.newId = () => 'f3e809ce-7e21-46bf-bd05-' + String(++sequence).padStart(12, '0');

  function openDocument(tabId, initialUrl) {
    const { window } = new JSDOM('', { url: initialUrl, runScripts: 'outside-only' });
    t.after(() => window.close());
    const documentId = 'document-' + tabId;
    const navigation = new window.EventTarget();
    const listeners = [];
    // Chromium sends the isolated script context URL, which can outlive a pushState navigation.
    const sender = { ...sourceSender, url: initialUrl, origin: new URL(initialUrl).origin,
      tab: { id: tabId }, documentId };
    const history = simulated(request => {
      assert.equal(request.pathname, '/backend-api/conversations/' + window.location.pathname.split('/').at(-1));
      return json(page([record('question', 'user', 'Question'), record('reply', 'assistant', 'Answer')]));
    });
    const document = {
      window, sender, listeners, documentId, requests: history.calls, pending: undefined, failureReply: undefined,
      navigate(destination) {
        const event = new window.Event('navigate');
        Object.defineProperty(event, 'destination', { value: { url: destination, sameDocument: true } });
        navigation.dispatchEvent(event);
        window.history.pushState(null, '', destination);
      },
    };
    Object.assign(window, {
      navigation, AbortController, AbortSignal, Blob, Headers, Response, TextEncoder, TextDecoder,
      async fetch(request, options) {
        if (!document.pending) return history.fetch(request, options);
        document.pending.resolve();
        return new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
      },
      chrome: { runtime: {
        id: extensionId,
        onMessage: { addListener(listener) { listeners.push(listener); } },
        async sendMessage(message) {
          const response = await (message.target === 'worker'
            ? api.coordinator.message(message, sender) : offscreen.receive(message, sender));
          const run = runs.get(message.id);
          run.replies.push({ kind: message.kind, response });
          if (message.kind === 'commit' || message.kind === 'failed') run.done.resolve({ kind: message.kind, response });
          if (message.kind === 'failed') await document.failureReply?.promise;
          return response;
        },
      } },
    });
    documents.set(tabId, document);
    return document;
  }

  platform.tab = async tabId => ({ url: documents.get(tabId).window.location.href, active: tabId === activeTab });
  platform.inject = async tabId => {
    const document = documents.get(tabId);
    document.window.eval(bundle.text);
    assert.equal(document.listeners.length, 1);
    return document.documentId;
  };
  platform.tellSource = async (binding, message) => {
    const document = documents.get(binding.tabId);
    assert.equal(binding.documentId, document.documentId);
    if (message.kind === 'start') runs.set(message.id, { done: deferred(), replies: [] });
    let response;
    document.listeners[0]({ target: 'source', ...message }, workerSender, value => { response = structuredClone(value); });
    return response;
  };

  async function start(tabId = activeTab) {
    assert.deepEqual(await api.start({ tabId }), { ok: true });
    assert.equal(memory.job.source.url, documents.get(tabId).window.location.href);
    assert.equal(memory.job.source.documentId, documents.get(tabId).documentId);
    return memory.job.id;
  }
  async function complete(jobId) {
    const run = runs.get(jobId);
    assert.deepEqual(await run.done.promise, { kind: 'commit', response: { ok: true } }, JSON.stringify(run.replies));
    assert.equal((await api.status()).job.state.stage, 'downloading');
    memory.item.state = 'complete';
    await api.coordinator.downloadChanged(memory.item.id);
    assert.equal((await api.status()).job.state.stage, 'completed');
  }

  const first = openDocument(activeTab, url);
  const firstId = await start();
  await complete(firstId);
  first.navigate(nextUrl);
  await api.coordinator.sourceChanged(activeTab, nextUrl);
  await complete(await start());
  await complete(await start());
  assert.ok(first.requests.some(path => path.split('?')[0] === '/backend-api/conversations/other'));

  // Let the source report its own navigation failure, without a tab update settling the job first.
  first.pending = deferred();
  const navigatedId = await start();
  await first.pending.promise;
  assert.equal((await api.status()).job.state.stage, 'retrieving');
  first.navigate(url);
  assert.deepEqual(await runs.get(navigatedId).done.promise, { kind: 'failed', response: { ok: true } });
  assert.deepEqual((await api.status()).job.state, { stage: 'failed', error: 'changed' });

  first.pending = deferred();
  const cancelledId = await start();
  await first.pending.promise;
  assert.deepEqual(await api.send(first.sender, 'failed', { id: navigatedId, url: nextUrl, error: 'changed' }),
    { ok: false, error: 'interrupted' });
  const failureReply = deferred();
  first.failureReply = failureReply;
  t.after(() => failureReply.resolve());
  assert.deepEqual(await api.send(popupSender, 'cancel', { id: cancelledId }), { ok: true });
  assert.equal((await api.status()).job.state.stage, 'cancelled');
  assert.deepEqual(await runs.get(cancelledId).done.promise,
    { kind: 'failed', response: { ok: false, error: 'interrupted' } });
  first.pending = undefined;
  const afterCancelId = await start();
  failureReply.resolve();
  await complete(afterCancelId);

  activeTab++;
  const second = openDocument(activeTab, nextUrl);
  await complete(await start());
  assert.equal(second.listeners.length, 1);
  assert.equal(memory.downloaded.length, 5);
});

test('terminal cleanup does not hold status or the next export in the coordinator queue', async t => {
  for (const stage of ['completed', 'failed', 'cancelled']) {
    await t.test(stage, async () => {
      const { memory, platform, create, offscreen } = setup();
      const first = create();
      await first.start();
      await first.advance();
      await first.prepare();
      if (stage === 'completed') {
        await first.commit();
        await first.status();
        memory.item.state = 'complete';
      }

      const closing = deferred();
      const entered = deferred();
      const close = platform.closeFile;
      platform.closeFile = async () => {
        entered.resolve();
        await closing.promise;
        await close();
      };
      const settled = stage === 'completed' ? first.coordinator.downloadChanged(17)
        : stage === 'failed' ? first.send(sourceSender, 'failed', { id, error: 'file' })
          : first.cancel();
      try {
        await entered.promise;
        assert.equal(memory.job.state.stage, stage);
        assert.deepEqual(memory.revoked, []);
        const next = first;
        const startNext = { ...source, url: nextUrl };
        const sender = { ...sourceSender, url: nextUrl };
        const tell = platform.tellSource;
        platform.tellSource = async (binding, message) => {
          if (binding.url !== nextUrl) return tell(binding, message);
          assert.deepEqual(binding, startNext);
          assert.equal(message.id, nextId);
          if (message.kind === 'probe') return { running: true };
          assert.equal(message.kind, 'start');
          return { ok: true };
        };
        platform.newId = () => nextId;
        memory.tab = { url: nextUrl, active: true };

        // A delayed notification from the old tab lifecycle can be queued behind start.
        const status = next.status();
        const starting = next.start();
        const navigation = next.coordinator.sourceChanged(source.tabId);
        assert.deepEqual(await Promise.race([status, turn()]), {
          ok: true, job: {
            id, state: stage === 'failed' ? { stage, error: 'file' } : { stage }, file,
          },
        });
        assert.deepEqual(await Promise.race([starting, turn()]), { ok: true });
        await navigation;
        assert.equal(memory.job.id, nextId);
        assert.deepEqual(memory.job.state, { stage: 'validating' });
        assert.deepEqual(await next.start(), { ok: false, error: 'busy' });
        await next.coordinator.downloadChanged(17, objectUrl);
        assert.deepEqual(await next.send(sourceSender, 'failed', { id, error: 'file' }),
          { ok: false, error: 'interrupted' });
        for (const progress of [{ stage: 'retrieving', pages: 1, records: 2 }, { stage: 'processing' },
          { stage: 'formatting' }]) {
          assert.deepEqual(await next.send(sender, 'progress', { id: nextId, progress }), { ok: true });
        }
        const prepare = next.send(sender, 'prepare', { id: nextId, file });
        assert.equal(await Promise.race([prepare, turn()]), undefined);
        const duringCleanup = await Promise.race([next.status(), turn()]);
        assert.equal(duringCleanup?.job.state.stage, 'formatting');
        closing.resolve();
        assert.deepEqual(await prepare, { ok: true });
        assert.deepEqual(offscreen.receive({ target: 'file', kind: 'store', id: nextId, url: nextUrl, blob: freshBlob() }, sender),
          { ok: true });
        assert.deepEqual(await next.send(sender, 'commit', { id: nextId }), { ok: true });
        await next.status();
        if (stage === 'completed') {
          await next.coordinator.downloadChanged(17, objectUrl);
          assert.equal(memory.job.state.browserId, 18);
        }
        memory.item.state = 'complete';
        await next.coordinator.downloadChanged(memory.item.id);
        assert.equal((await next.status()).job.state.stage, 'completed');
        assert.deepEqual(memory.revoked, [objectUrl, nextObjectUrl]);
      } finally {
        closing.resolve();
        await settled;
      }
    });
  }
});

test('the service worker closes a restored terminal job’s document without a messaging handshake', async t => {
  const entered = deferred();
  const closing = deferred();
  const state = { schema: 3, id, source, state: { stage: 'completed' }, file };
  const noopEvent = { addListener() {} };
  let onMessage;
  const messages = [];
  globalThis.chrome = {
    runtime: {
      id: extensionId,
      getURL: path => 'chrome-extension://' + extensionId + '/' + path,
      ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
      async getContexts(filter) {
        assert.deepEqual(filter, { contextTypes: ['OFFSCREEN_DOCUMENT'],
          documentUrls: ['chrome-extension://' + extensionId + '/offscreen/index.html'] });
        return [{}];
      },
      onMessage: { addListener(listener) { onMessage = listener; } },
      sendMessage(message) { messages.push(message); return new Promise(() => {}); },
    },
    storage: { session: { get: async () => ({ exportJob: state }) } },
    offscreen: { closeDocument() { entered.resolve(); return closing.promise; } },
    tabs: { onRemoved: noopEvent, onReplaced: noopEvent, onUpdated: noopEvent },
    downloads: { onCreated: noopEvent, onChanged: noopEvent, onErased: noopEvent },
  };
  t.after(() => {
    closing.resolve();
    delete globalThis.chrome;
  });
  await import('../src/background/service-worker.ts');
  const response = deferred();
  assert.equal(onMessage({ target: 'worker', kind: 'status' }, popupSender, response.resolve), true);
  assert.equal(await Promise.race([entered.promise.then(() => true), turn()]), true);
  assert.deepEqual(await Promise.race([response.promise, turn()]), { ok: true });
  assert.deepEqual(messages, []);
});

test('popup restores a running job and renders final stages, outcomes and repeated updates in place', async () => {
  const { build } = await import('esbuild');
  const { readFile } = await import('node:fs/promises');
  const { JSDOM } = await import('jsdom');
  const { fileURLToPath } = await import('node:url');
  const { outputFiles: [bundle] } = await build({
    entryPoints: [fileURLToPath(new URL('../src/popup/popup.ts', import.meta.url))],
    bundle: true, write: false, platform: 'browser', format: 'iife',
  });
  const html = await readFile(new URL('../src/popup/index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  try {
    const wait = () => new Promise(resolve => setImmediate(resolve));
    const initial = deferred();
    const cancellation = deferred();
    const requests = [];
    let onChange;
    let onTabUpdate;
    let stored = { schema: 3, id, source, state: { stage: 'files', done: 2, total: 5 } };
    const initialSnapshot = deferred();
    const notify = () => onChange({ exportJob: { newValue: stored } });
    dom.window.chrome = {
      storage: {
        local: { get: async () => ({ exportPreferences: {
          format: 'txt', range: { kind: 'custom', count: '7' }, images: true,
        } }) },
        session: {
          onChanged: { addListener(callback) { onChange = callback; } },
          get: () => initialSnapshot.promise,
        },
      },
      tabs: { query: async () => [{ id: 5, url }], onUpdated: { addListener(callback) { onTabUpdate = callback; } } },
      runtime: { async sendMessage(message) {
        requests.push(message);
        if (message.kind === 'status') await initial.promise;
        if (message.kind === 'cancel') return cancellation.promise;
        if (message.kind === 'dismiss') {
          stored = undefined;
          notify();
        }
        return { ok: true };
      } },
    };
    const copied = [];
    let rejectClipboard = false;
    let resetCopyLabel;
    Object.defineProperty(dom.window.navigator, 'clipboard', { value: {
      async writeText(value) {
        if (rejectClipboard) throw new dom.window.DOMException('Clipboard blocked', 'NotAllowedError');
        copied.push(value);
      },
    } });
    dom.window.setTimeout = (callback, delay) => {
      assert.equal(delay, 2_000);
      resetCopyLabel = callback;
      return 1;
    };
    dom.window.clearTimeout = () => { resetCopyLabel = undefined; };
    dom.window.eval(bundle.text);
    const element = id => dom.window.document.getElementById(id);
    const action = element('action');
    const copyPrompt = element('copy-restoration');
    const copyLabel = 'Copy restoration prompt';
    const guidance = 'Attach your export to a new AI session and paste this prompt.';
    const content = element('state-content');
    const warnings = element('warnings');
    const summary = element('file-summary');
    const progress = element('progress');
    const shell = ['main', 'main > h1', '#state-content', 'footer', '#action', '#job-status', '#progress']
      .map(selector => [selector, dom.window.document.querySelector(selector)]);
    async function render(state, info) {
      stored = { schema: 3, id, source, state, ...(info ? { file: info } : {}) };
      notify();
      await wait();
      for (const [selector, node] of shell) assert.equal(dom.window.document.querySelector(selector), node);
      assert.equal(element('configuration').hidden, true);
      assert.equal(element('job').hidden, false);
    }
    assert.equal(element('configuration').hidden, true);
    assert.equal(element('loading').hidden, false);
    assert.ok(copyPrompt.closest('[hidden]'));
    notify();
    initialSnapshot.resolve({ exportJob: { ...stored, state: { stage: 'validating' } } });
    await wait();
    assert.equal(element('configuration').hidden, true);
    assert.equal(element('loading').hidden, true);
    assert.equal(action.textContent, 'Cancel');
    assert.equal(element('progress').value, 2);
    initial.resolve();
    action.focus();

    stored = { ...stored, state: { stage: 'files', done: 3, total: 5 } };
    notify();
    await wait();
    assert.equal(element('progress').value, 3);
    assert.equal(dom.window.document.activeElement, action);
    for (const [request, expected] of [
      [{ kind: 'fileMetadata', attempt: 1, delay: 2000, reason: 'inactivity' }, /File lookup stalled while waiting for data/],
      [{ kind: 'fileBytes', attempt: 1, delay: 2000, reason: 'inactivity' }, /stalled while waiting for data/],
      [{ kind: 'fileBytes', attempt: 1, delay: 7000, status: 429 }, /HTTP 429.*7 s/],
      [{ kind: 'publicImage', attempt: 1, delay: 2000, reason: 'network' }, /failed with a network error/],
    ]) {
      const reply = await showRetry(request);
      assert.match(reply, expected);
    }

    async function showRetry(request) {
      // Exercise the same validation used by the coordinator before popup rendering.
      const { progressFrom } = await import('../src/shared/protocol.ts');
      const state = progressFrom({ stage: 'files', done: 3, total: 5, request });
      assert.deepEqual(state.request, request);
      stored = { ...stored, state };
      notify();
      await wait();
      assert.equal(dom.window.document.activeElement, action);
      return element('retry-detail').textContent;
    }

    for (const [state, title] of [
      [{ stage: 'formatting' }, 'Formatting document'],
      [{ stage: 'formatting', packaging: true }, 'Packaging ZIP'],
      [{ stage: 'formatting', checking: true, request: { kind: 'check', attempt: 2 } }, 'Checking for changes'],
      [{ stage: 'downloading', url: objectUrl }, 'Downloading'],
    ]) {
      await render(state, state.stage === 'downloading' ? file : undefined);
      assert.equal(element('job-heading').textContent, title);
      assert.equal(progress.hidden, false);
      assert.equal(progress.hasAttribute('value'), false);
      assert.equal(summary.hidden, true);
      assert.ok(copyPrompt.closest('[hidden]'));
      assert.equal(warnings.hidden, true);
      assert.equal(action.textContent, 'Cancel');
      assert.equal(dom.window.document.activeElement, action);
      if (state.checking) assert.match(element('retry-detail').textContent, /Source check request, attempt 2/);
    }
    assert.equal(element('retry-detail').hidden, true);
    assert.equal(element('job-detail').textContent, 'Waiting for Chrome to finish.');
    await render({ stage: 'completed' }, file);
    assert.equal(element('job-heading').textContent, 'Download complete');
    assert.equal(element('job-detail').textContent, guidance);
    assert.equal(progress.hidden, true);
    assert.equal(summary.hidden, false);
    assert.equal(warnings.hidden, true);
    assert.equal(element('filename').textContent, file.name);
    assert.equal(action.textContent, 'Done');
    assert.equal(copyPrompt.closest('[hidden]'), null);
    assert.equal(copyPrompt.textContent, copyLabel);
    const successText = content.textContent;
    copyPrompt.click();
    assert.notEqual(copyPrompt.textContent, 'Copied');
    await wait();
    assert.equal(copied.length, 1);
    const [prompt] = copied;
    // Pin the original UTF-8 bytes, including the trailing newline.
    assert.equal(createHash('sha256').update(prompt).digest('hex'),
      '43fed10f4d21a212fa7928b7cb040e5a29db447aada99141b307e6842b9fd4b0');
    assert.ok(!successText.includes(prompt.trim()));
    assert.ok(!content.textContent.includes(prompt.trim()));
    assert.equal(copyPrompt.textContent, 'Copied');
    assert.equal(element('action'), action);
    assert.equal(action.textContent, 'Done');
    resetCopyLabel();
    assert.equal(copyPrompt.textContent, copyLabel);
    action.click();
    await wait();
    assert.deepEqual(requests.map(message => message.kind), ['status', 'dismiss']);
    assert.equal(element('configuration').hidden, false);
    assert.equal(element('custom').value, '7');
    assert.equal(element('custom').hidden, false);
    assert.equal(action.textContent, 'Export conversation');
    assert.equal(element('attachments').checked, false);
    assert.equal(element('created').checked, false);
    assert.equal(element('web').checked, true);
    assert.match(element('file-hint').textContent, /ZIP/);

    const warnedFile = { ...file, name: 'Research-'.repeat(15) + 'archive.zip', files: 2,
      warnings: { ...file.warnings, missing: 2, oversized: 1, preview: 1, placement: 1 },
    };
    for (const state of [
      { stage: 'validating' }, { stage: 'retrieving', pages: 2, records: 40 }, { stage: 'processing' },
      { stage: 'formatting' }, { stage: 'formatting', packaging: true }, { stage: 'formatting', checking: true },
      { stage: 'downloading', url: objectUrl },
    ]) {
      await render(state, state.stage === 'downloading' ? warnedFile : undefined);
      assert.equal(progress.hidden, false);
      assert.equal(summary.hidden, true);
    }
    action.focus();
    action.click();
    action.click();
    assert.equal(requests.filter(request => request.kind === 'cancel').length, 1);
    assert.equal(action.getAttribute('aria-disabled'), 'true');
    assert.equal(action.disabled, false);
    assert.equal(dom.window.document.activeElement, action);
    await render({ stage: 'downloading', url: objectUrl, cancelling: true }, warnedFile);
    assert.equal(element('job-heading').textContent, 'Cancelling download');
    await render({ stage: 'warnings' }, warnedFile);
    cancellation.resolve({ ok: false, error: 'interrupted' });
    await wait();
    assert.equal(element('job-heading').textContent, 'Done with warnings');
    assert.equal(element('job-detail').textContent, guidance);
    assert.equal(copyPrompt.closest('[hidden]'), null);
    rejectClipboard = true;
    copyPrompt.click();
    await wait();
    assert.equal(copyPrompt.textContent, 'Could not copy. Try again.');
    assert.deepEqual(copied, [prompt]);
    rejectClipboard = false;
    copyPrompt.click();
    await wait();
    assert.equal(copyPrompt.textContent, 'Copied');
    assert.deepEqual(copied, [prompt, prompt]);
    assert.equal(element('action-error').hidden, true);
    assert.equal(action.textContent, 'Done');
    assert.equal(action.getAttribute('aria-disabled'), 'false');
    assert.equal(progress.hidden, true);
    assert.equal(summary.hidden, false);
    assert.equal(summary.nextElementSibling, warnings);
    assert.equal(element('filename').textContent, warnedFile.name);
    assert.equal(warnings.hidden, false);
    assert.equal(warnings.children.length, 4);

    const mutations = [];
    const observer = new dom.window.MutationObserver(records => mutations.push(...records));
    for (const node of [progress, summary, warnings]) {
      observer.observe(node, { attributes: true, childList: true, subtree: true });
    }
    content.scrollTop = 50;
    await render({ stage: 'warnings' }, structuredClone(warnedFile));
    assert.deepEqual(mutations, []);
    assert.equal(content.scrollTop, 50);
    assert.equal(dom.window.document.activeElement, action);
    observer.disconnect();
    action.click();
    await wait();
    assert.equal(content.scrollTop, 0);
    assert.equal(warnings.hidden, true);
    assert.equal(warnings.children.length, 0);
    assert.equal(element('configuration').hidden, false);
    assert.ok(copyPrompt.closest('[hidden]'));
    assert.equal(copyPrompt.textContent, copyLabel);
    assert.equal(resetCopyLabel, undefined);

    for (const [state, title, description] of [
      [{ stage: 'cancelled' }, 'Export cancelled', ''],
      [{ stage: 'failed', error: 'download' }, 'Export failed', /Chrome could not finish/],
    ]) {
      await render(state);
      assert.equal(element('job-heading').textContent, title);
      if (description) assert.match(element('job-detail').textContent, description);
      else assert.equal(element('job-detail').textContent, '');
      assert.equal(progress.hidden, true);
      assert.equal(summary.hidden, true);
      assert.equal(warnings.hidden, true);
      assert.equal(action.textContent, 'Try again');
      assert.ok(copyPrompt.closest('[hidden]'));
      copyPrompt.click();
      await wait();
      assert.deepEqual(copied, [prompt, prompt]);
      action.click();
      await wait();
      assert.equal(element('configuration').hidden, false);
      assert.equal(element('custom').value, '7');
    }

    element('web').click();
    assert.match(element('file-hint').textContent, /TXT/);
    element('created').click();
    assert.match(element('file-hint').textContent, /ZIP/);
    element('attachments').click();
    element('web').click();
    assert.match(element('file-hint').textContent, /ZIP/);
    action.click();
    await wait();
    assert.deepEqual(JSON.parse(JSON.stringify(requests.at(-1))), {
      target: 'worker', kind: 'start', tabId: 5,
      options: { format: 'txt', range: { kind: 'custom', count: '7' },
        files: { attachments: true, created: true, web: true } },
    });
    await render({ stage: 'completed' }, file);
    onTabUpdate(5, { url: nextUrl }, { id: 5, url: nextUrl });
    assert.equal(element('configuration').hidden, false);
    assert.equal(action.textContent, 'Export conversation');
    await render({ stage: 'retrieving', pages: 1, records: 2 });
    assert.equal(action.textContent, 'Cancel');
    onTabUpdate(5, { url }, { id: 5, url });
    assert.equal(action.textContent, 'Cancel');
  } finally {
    dom.window.close();
  }
});
