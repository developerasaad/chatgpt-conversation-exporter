// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import {
  chatOrigin, ExportError, object, pause, text, whole, yieldToBrowser,
  type Chat,
} from '../shared/model.ts';

const turnCount = '25';
const transient = new Set([408, 429, 500, 502, 503, 504]);
const changing = new Set(['in_progress', 'pending', 'streaming']);

const requestTimeout = 120_000;
const imageTimeouts = { inactivity: 120_000, total: 300_000 };

export type RequestKind = 'session' | 'latest' | 'older' | 'check' | 'imageMetadata' | 'image' | 'publicImage';
export interface RequestProgress {
  kind: RequestKind;
  attempt: number;
  delay?: number;
  status?: number;
  reason?: 'network' | 'timeout' | 'inactivity';
}

interface Context {
  chat: Chat;
  signal: AbortSignal;
  checkSource: () => void;
  readAccount: () => string | null;
  progress: (pages: number, records: number) => void;
  requestProgress: (retry?: RequestProgress) => void;
  fetch?: typeof fetch;
  wait?: typeof pause;
  timeout?: number;
  imageTimeouts?: typeof imageTimeouts;
}

type RecordData = Record<string, unknown>;
interface Snapshot {
  current_node?: string;
  conversation_id?: string;
  update_time?: number;
  title?: string;
}

interface Page {
  records: unknown[];
  previous: boolean;
  next: boolean;
  cursor?: string;
}

function readSnapshot(data: RecordData, chat: Chat): Snapshot {
  const snapshot: Snapshot = {};
  for (const key of ['current_node', 'conversation_id'] as const) {
    const value = data[key];
    if (value == null) continue;
    const parsed = text(value);
    if (!parsed) throw new ExportError('schema');
    snapshot[key] = parsed;
  }
  if (snapshot.conversation_id && snapshot.conversation_id !== chat.id) {
    throw new ExportError('modified');
  }
  if (data.update_time != null) {
    if (typeof data.update_time !== 'number' || !Number.isFinite(data.update_time)) {
      throw new ExportError('schema');
    }
    snapshot.update_time = data.update_time;
  }
  if (data.title != null && typeof data.title !== 'string') throw new ExportError('schema');
  if (typeof data.title === 'string' && data.title.trim()) snapshot.title = data.title;
  return snapshot;
}

function mergeSnapshot(target: Snapshot, incoming: Snapshot): void {
  for (const key of ['current_node', 'conversation_id', 'update_time', 'title'] as const) {
    if (target[key] !== undefined && incoming[key] !== undefined && target[key] !== incoming[key]) {
      throw new ExportError('modified');
    }
  }
  Object.assign(target, incoming);
}

function asPage(data: RecordData): Page {
  const info = object(data.page_info);
  if (!Array.isArray(data.messages) || typeof info?.has_previous_page !== 'boolean' ||
      (info.has_next_page !== undefined && typeof info.has_next_page !== 'boolean')) {
    throw new ExportError('history');
  }
  const cursor = text(info.start_cursor);
  if ((info.start_cursor != null && typeof info.start_cursor !== 'string') ||
      (info.has_previous_page && (!cursor || !data.messages.length))) {
    throw new ExportError('history');
  }
  return {
    records: data.messages,
    previous: info.has_previous_page,
    next: info.has_next_page === true,
    ...(cursor ? { cursor } : {}),
  };
}

async function treeBranch(data: RecordData, signal: AbortSignal): Promise<unknown[]> {
  const mapping = object(data.mapping);
  let node = text(data.current_node);
  if (!mapping || !node) throw new ExportError('history');
  const records: unknown[] = [];
  const seen = new Set<string>();
  while (node !== undefined) {
    if (seen.has(node) || !Object.hasOwn(mapping, node)) throw new ExportError('history');
    const entry = object(mapping[node]);
    if (!entry || (entry.parent !== null && !text(entry.parent)) ||
        !Object.hasOwn(entry, 'message') || (entry.id !== undefined && entry.id !== node)) {
      throw new ExportError('history');
    }
    seen.add(node);
    if (entry.message !== null) records.push({ id: node, message: entry.message });
    node = text(entry.parent);
    if (seen.size % 128 === 0) await yieldToBrowser(signal);
  }
  return records.reverse();
}

function pagePath(path: string, before?: string): string {
  const params = new URLSearchParams({ num_turns: turnCount, include_has_versions: 'true' });
  if (before) params.set('before', before);
  return path + '?' + params;
}

function responseObject(value: unknown): RecordData {
  const data = object(value);
  if (!data) throw new ExportError('schema');
  return data;
}

function fallback(error: unknown): boolean {
  return error instanceof ExportError && (error.status === 404 || error.status === 405);
}

export function messageRecord(value: unknown): { message: RecordData; id?: string } {
  const record = object(value);
  if (!record) throw new ExportError('schema');
  const message = Object.hasOwn(record, 'message') ? object(record.message) : record;
  const candidateId = message?.id ?? record.id;
  const id = text(candidateId);
  if (!message || (candidateId != null && !id)) throw new ExportError('schema');
  return { message, ...(id ? { id } : {}) };
}

export function checkMessageStatus(message: RecordData): void {
  if (typeof message.status === 'string' && changing.has(message.status)) {
    throw new ExportError('modified');
  }
}

function activeAnchor(records: unknown[], tree: boolean): string {
  // The pagination API returns an ordered active slice. Compare its tail as well
  // as the server's branch and update fields when checking for concurrent edits.
  const relevant = tree ? records.slice(-50) : records;
  return records.length + ':' + JSON.stringify(relevant.map(record => {
    const { message, id } = messageRecord(record);
    checkMessageStatus(message);
    const metadata = object(message.metadata);
    return [
      id, message.author, message.recipient, message.channel, message.status, message.content,
      metadata?.is_visually_hidden_from_conversation, metadata?.is_user_system_message,
      metadata?.is_redacted, metadata?.attachments, metadata?.content_references,
      metadata?.image_gen_title, metadata?.image_gen_task_id, metadata?.is_complete, metadata?.model_dil_v2,
    ];
  }));
}

function indexPage(records: unknown[], order: Map<string, number>, first: number, older: boolean): number {
  const pageIds = new Set<string>();
  const added: string[] = [];
  let overlap = 0;
  let progressed = false;
  for (const record of records) {
    const { message, id } = messageRecord(record);
    checkMessageStatus(message);
    if (!id) {
      progressed = true;
      continue;
    }
    if (pageIds.has(id)) continue;
    pageIds.add(id);
    const previously = order.get(id);
    if (previously === undefined) {
      if (overlap) throw new ExportError('history');
      added.push(id);
      progressed = true;
    } else if (previously !== first + overlap++) {
      throw new ExportError('history');
    }
  }
  if (older && !progressed) throw new ExportError('history');
  const start = first - added.length;
  for (const [index, id] of added.entries()) order.set(id, start + index);
  return start;
}

function statusCode(status: number): ExportError {
  if (status === 401) return new ExportError('signedOut', status);
  if (status === 403) return new ExportError('denied', status);
  if (status === 404 || status === 405) return new ExportError('inaccessible', status);
  if (status === 429) return new ExportError('rateLimit', status);
  return new ExportError('service', status);
}

function retryDelay(value: string | null, attempt: number): number {
  if (!value) return 2000 * attempt;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Math.max(2000 * attempt, Number.isNaN(delay) ? 0 : delay);
}

interface History { title: string; chunks: unknown[][] }

export function createAcquisition(context: Context) {
  const { chat, signal } = context;
  const fetchRequest = context.fetch ?? globalThis.fetch.bind(globalThis);
  const wait = context.wait ?? pause;
  const account = context.readAccount();
  const root = '/backend-api/conversations/' + encodeURIComponent(chat.id);
  const legacy = '/backend-api/conversation/' + encodeURIComponent(chat.id);
  const sessionPath = '/api/auth/session';
  let token: string | undefined;
  let userId: string | undefined;
  let latest: { path: string; snapshot: Snapshot; anchor: string; tree: boolean; previous?: boolean } | undefined;

  function check(): void {
    signal.throwIfAborted();
    context.checkSource();
    if (context.readAccount() !== account) throw new ExportError('modified');
  }

  async function request<T>(
    url: URL, kind: RequestKind, init: RequestInit & { targetAddressSpace?: 'public' },
    decode: (response: Response, onProgress: () => void) => Promise<T>,
  ): Promise<T> {
    const binary = kind === 'image' || kind === 'publicImage';
    const limits = context.imageTimeouts ?? imageTimeouts;
    const overall = binary ? new AbortController() : undefined;
    const lifetime = overall ? AbortSignal.any([signal, overall.signal]) : signal;
    const deadline = overall && setTimeout(() => overall.abort(new ExportError('imageDeadline')), limits.total);

    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        check();
        lifetime.throwIfAborted();
        context.requestProgress({ kind, attempt });
        const timeout = new AbortController();
        const attemptSignal = AbortSignal.any([lifetime, timeout.signal]);
        const interval = binary ? limits.inactivity : context.timeout ?? requestTimeout;
        const timeoutCode = binary ? 'imageStall' : 'timeout';
        let timer = setTimeout(expire, interval);
        function expire() {
          timeout.abort(new ExportError(timeoutCode));
        }
        function onProgress() {
          check();
          attemptSignal.throwIfAborted();
          clearTimeout(timer);
          timer = setTimeout(expire, interval);
        }

        let delay = 2000 * attempt;
        let failure: ExportError;
        let receivedHeaders = false;
        try {
          const response = await fetchRequest(url, {
            method: 'GET', ...init, redirect: 'manual',
            cache: 'no-store', referrerPolicy: 'no-referrer', signal: attemptSignal,
          });
          receivedHeaders = true;
          if (response.type === 'opaqueredirect' || response.redirected ||
              (init.targetAddressSpace && response.url && response.url !== url.href) ||
              (response.status >= 300 && response.status < 400)) {
            if (response.body) void response.body.cancel().catch(() => {});
            throw new ExportError(kind === 'session' ? 'signedOut' : 'denied');
          }
          if (!response.ok) {
            delay = retryDelay(response.headers.get('Retry-After'), attempt);
            if (response.body) void response.body.cancel().catch(() => {});
            throw statusCode(response.status);
          }
          if (binary) onProgress();
          const result = await decode(response, onProgress);
          check();
          attemptSignal.throwIfAborted();
          return result;
        } catch (error) {
          check();
          lifetime.throwIfAborted();
          failure = timeout.signal.aborted ? new ExportError(timeoutCode)
            : error instanceof ExportError ? error
            : error instanceof TypeError ? new ExportError('network')
            : new ExportError('schema');
        } finally {
          clearTimeout(timer);
        }
        const reason = failure.code === 'imageStall' ? 'inactivity'
          : failure.code === 'timeout' ? 'timeout' : failure.code === 'network' ? 'network' : undefined;
        const retryable = failure.status === undefined ? reason !== undefined : transient.has(failure.status);
        // A public request rejected before headers may have been blocked by
        // the browser. Let the collector try the next verified source instead.
        const rejectedPublicRequest = kind === 'publicImage' && !receivedHeaders && reason === 'network';
        if (!retryable || rejectedPublicRequest || attempt === 3 || delay > 60_000) throw failure;
        const retry: RequestProgress = { kind, attempt, delay };
        if (failure.status !== undefined) retry.status = failure.status;
        else if (reason) retry.reason = reason;
        context.requestProgress(retry);
        await wait(delay, lifetime);
      }
      throw new ExportError('service');
    } finally {
      clearTimeout(deadline);
    }
  }

  function authenticated<T>(
    path: string, kind: RequestKind, decode: (response: Response, onProgress: () => void) => Promise<T>,
  ): Promise<T> {
    const url = new URL(path, chatOrigin);
    if (url.origin !== chatOrigin || url.username || url.password) throw new ExportError('image');
    const headers = new Headers({
      Accept: url.pathname === '/backend-api/estuary/content' ? 'image/*, application/octet-stream' : 'application/json',
    });
    if (path !== sessionPath && token) {
      headers.set('Authorization', 'Bearer ' + token);
      if (account) headers.set('chatgpt-account-id', account);
    }
    return request(url, kind, { headers, credentials: 'same-origin' }, decode);
  }

  function get(path: string, kind: RequestKind): Promise<RecordData> {
    return authenticated(path, kind, async response => responseObject(await response.json()));
  }

  async function load(): Promise<History> {
    const session = await get(sessionPath, 'session');
    token = text(session.accessToken);
    if (!token || !/^[\x21-\x7e]+$/.test(token)) throw new ExportError('signedOut');
    userId = text(object(session.user)?.id);

    let path = pagePath(root);
    let data: RecordData;
    try {
      data = await get(path, 'latest');
    } catch (error) {
      if (!fallback(error)) throw error;
      path = legacy;
      data = await get(path, 'latest');
    }
    const snapshot = readSnapshot(data, chat);
    if (data.mapping != null) {
      const records = await treeBranch(data, signal);
      latest = { path, snapshot: { ...snapshot }, anchor: activeAnchor(records, true), tree: true };
      context.progress(1, records.length);
      return { title: snapshot.title ?? 'ChatGPT', chunks: [records] };
    }
    if (data.messages == null) {
      path = pagePath(root + '/messages');
      data = await get(path, 'latest');
      const applicable = readSnapshot(data, chat);
      if (applicable.title !== undefined) delete snapshot.title;
      mergeSnapshot(snapshot, applicable);
    }
    let page = asPage(data);
    if (page.next) throw new ExportError('history');
    latest = {
      path, snapshot: readSnapshot(data, chat), anchor: activeAnchor(page.records, false), tree: false, previous: page.previous,
    };
    const recordOrder = new Map<string, number>();
    let first = indexPage(page.records, recordOrder, 0, false);
    const chunks = [page.records];
    let total = page.records.length;
    context.progress(1, total);
    const cursors = new Set<string>();
    while (page.previous) {
      const cursor = page.cursor;
      if (!cursor || cursors.has(cursor)) throw new ExportError('history');
      cursors.add(cursor);
      try {
        data = await get(pagePath(root + '/messages', cursor), 'older');
      } catch (error) {
        if (!fallback(error)) throw error;
        data = await get(pagePath(root, cursor), 'older');
      }
      mergeSnapshot(snapshot, readSnapshot(data, chat));
      page = asPage(data);
      if (!page.records.length || (page.cursor && cursors.has(page.cursor))) {
        throw new ExportError('history');
      }
      first = indexPage(page.records, recordOrder, first, true);
      chunks.push(page.records);
      total += page.records.length;
      context.progress(chunks.length, total);
    }
    return { title: snapshot.title ?? 'ChatGPT', chunks: chunks.reverse() };
  }

  async function verify(): Promise<void> {
    check();
    if (!latest) throw new ExportError('history');
    const session = await get(sessionPath, 'check');
    if (!text(session.accessToken) || text(object(session.user)?.id) !== userId) {
      throw new ExportError('modified');
    }
    const data = await get(latest.path, 'check');
    const after = readSnapshot(data, chat);
    for (const key of ['current_node', 'conversation_id', 'update_time', 'title'] as const) {
      if (latest.snapshot[key] !== after[key]) throw new ExportError('modified');
    }
    const page = latest.tree ? undefined : asPage(data);
    if (page?.next || page?.previous !== latest.previous ||
        activeAnchor(page?.records ?? await treeBranch(data, signal), latest.tree) !== latest.anchor) {
      throw new ExportError('modified');
    }
    context.requestProgress();
  }

  async function image(id: string): Promise<Blob> {
    if (!fileId(id)) throw new ExportError('image');
    const params = new URLSearchParams({ conversation_id: chat.id, inline: 'false' });
    const metadata = await get('/backend-api/files/download/' + encodeURIComponent(id) + '?' + params, 'imageMetadata');
    const location = typeof metadata.download_url === 'string' ? URL.parse(metadata.download_url) : null;
    if (metadata.status !== 'success' || !location || location.origin !== chatOrigin ||
        location.username || location.password || location.pathname !== '/backend-api/estuary/content' ||
        location.searchParams.getAll('id').length !== 1 || location.searchParams.get('id') !== id ||
        !location.searchParams.get('sig')) {
      throw new ExportError('image');
    }
    return authenticated(location.href, 'image', readImage);
  }

  function publicImage(value: string): Promise<Blob> {
    const url = publicImageUrl(value);
    if (!url) throw new ExportError('image');
    const init = { credentials: 'omit', mode: 'cors', targetAddressSpace: 'public' } as const;
    return request(url, 'publicImage', init, readImage);
  }

  return { load, verify, image, publicImage, check };
}

export function fileId(value: unknown): value is string {
  return typeof value === 'string' && /^file(?:_|-)[a-zA-Z0-9]{8,128}$/.test(value);
}

export function publicImageUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) return;
  const host = url.hostname.replace(/\.$/, '');
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/i.test(host) ||
      /\.(?:localhost|local|localdomain|internal|home|lan|intranet|private|corp|test|invalid|onion|arpa)$/i.test(host)) return;
  url.hash = '';
  return url;
}

const imageLimit = 64 * 1024 * 1024;
async function readImage(response: Response, onProgress: () => void): Promise<Blob> {
  const size = Number(response.headers.get('Content-Length'));
  const type = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  if ((whole(size) && size > imageLimit) || !type || !response.body) {
    if (response.body) void response.body.cancel().catch(() => {});
    throw new ExportError('image');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      if (!value.byteLength) continue;
      onProgress();
      bytes += value.byteLength;
      if (bytes > imageLimit) throw new ExportError('image');
      // Fetch byte streams supply ArrayBuffer-backed chunks.
      if (value.buffer instanceof ArrayBuffer) {
        chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      } else {
        chunks.push(new Uint8Array(value));
      }
    }
  } finally {
    if (!finished) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return new Blob(chunks, { type });
}
