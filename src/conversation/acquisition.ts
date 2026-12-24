// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import {
  chatOrigin, equalJson, ExportError, hiddenMessage, individualFileLimit, internalContentTypes,
  object, pause, text, whole, yieldToBrowser,
  type Chat, type FileCandidate, type FileLocator,
} from '../shared/model.ts';
import type { RequestKind, RequestProgress } from '../shared/protocol.ts';

const turnCount = '25';
const transient = new Set([408, 429, 500, 502, 503, 504]);
const changing = new Set(['in_progress', 'pending', 'streaming']);

const requestInactivity = 120_000;

interface Context {
  chat: Chat;
  signal: AbortSignal;
  checkSource: () => void;
  readAccount: () => string | null;
  progress: (pages: number, records: number) => void;
  requestProgress: (retry?: RequestProgress) => void;
  fetch?: typeof fetch;
  wait?: typeof pause;
  inactivity?: number;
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

async function responseBoundary(records: unknown[], signal: AbortSignal): Promise<boolean> {
  for (let index = records.length - 1; index >= 0; index--) {
    if ((records.length - index) % 128 === 0) await yieldToBrowser(signal);
    const { message } = messageRecord(records[index]);
    const role = object(message.author)?.role;
    const metadata = object(message.metadata);
    const type = text(object(message.content)?.content_type);
    const visible = !hiddenMessage(metadata) && (!message.recipient || message.recipient === 'all') &&
      Boolean(type && !internalContentTypes.has(type));
    if (role === 'user' && visible) return true;
    if (role !== 'assistant' && role !== 'tool') continue;

    const interrupted = object(metadata?.finish_details)?.type === 'interrupted';
    const settled = interrupted || message.status === 'finished_successfully' &&
      message.end_turn !== false && metadata?.is_complete !== false;
    // Earlier records outside the newest unresolved response cannot establish
    // current generation. A response can span more than one page.
    if (settled && visible && role === 'assistant' && (!message.channel || message.channel === 'final')) return true;
    if (!interrupted && typeof message.status === 'string' && changing.has(message.status)) {
      throw new ExportError('modified');
    }
  }
  return false;
}

function anchorRecord(record: unknown, tree: boolean): unknown[] {
  const { message, id } = messageRecord(record);
  const metadata = object(message.metadata);
  return [
    tree ? object(record)?.id : undefined, id, message.author, message.recipient, message.channel,
    message.status, message.end_turn, message.content, metadata?.is_visually_hidden_from_conversation,
    metadata?.is_user_system_message, metadata?.is_redacted, metadata?.is_thinking_preamble_message,
    metadata?.attachments, metadata?.content_references, metadata?.image_gen_title, metadata?.image_gen_task_id,
    metadata?.is_complete, metadata?.is_error, metadata?.finish_details, metadata?.model_dil_v2,
  ];
}

async function activeAnchor(records: unknown[], tree: boolean, signal: AbortSignal): Promise<unknown[][]> {
  const anchor: unknown[][] = [];
  for (const record of records) {
    if (anchor.length % 128 === 127) await yieldToBrowser(signal);
    anchor.push(anchorRecord(record, tree));
  }
  return anchor;
}

interface IndexedRecord { position: number; message: RecordData }

function indexPage(records: unknown[], order: Map<string, IndexedRecord>, first: number, older: boolean): number {
  const pageMessages = new Map<string, RecordData>();
  const added: [string, RecordData][] = [];
  let overlap = 0;
  let progressed = false;
  for (const record of records) {
    const { id, message } = messageRecord(record);
    if (!id) {
      progressed = true;
      continue;
    }
    const duplicate = pageMessages.get(id);
    if (duplicate) {
      if (!equalJson(duplicate, message)) throw new ExportError('history');
      continue;
    }
    pageMessages.set(id, message);
    const previously = order.get(id);
    if (previously === undefined) {
      if (overlap) throw new ExportError('history');
      added.push([id, message]);
      progressed = true;
    } else if (previously.position !== first + overlap++ || !equalJson(previously.message, message)) {
      throw new ExportError('history');
    }
  }
  if (older && !progressed) throw new ExportError('history');
  const start = first - added.length;
  for (const [index, [id, message]] of added.entries()) order.set(id, { position: start + index, message });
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

function accessToken(session: RecordData): string | undefined {
  const token = text(session.accessToken);
  return token && /^[\x21-\x7e]+$/.test(token) ? token : undefined;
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
  let latest: { path: string; snapshot: Snapshot; anchor: unknown[][]; tree: boolean; previous?: boolean } | undefined;

  function check(): void {
    signal.throwIfAborted();
    context.checkSource();
    if (context.readAccount() !== account) throw new ExportError('modified');
  }

  async function request<T>(
    url: URL, kind: RequestKind, init: RequestInit & { targetAddressSpace?: 'public' },
    decode: (response: Response, transfer: Transfer) => Promise<T>, requestSignal = signal,
  ): Promise<T> {
    const binary = kind === 'fileBytes' || kind === 'publicImage';
    const interval = context.inactivity ?? requestInactivity;
    for (let attempt = 1; attempt <= 3; attempt++) {
      check();
      requestSignal.throwIfAborted();
      context.requestProgress({ kind, attempt });
      const stalled = new AbortController();
      const attemptSignal = AbortSignal.any([requestSignal, stalled.signal]);
      let timer = setTimeout(expire, interval);
      let complete = false;
      function expire() {
        stalled.abort(new ExportError('inactivity'));
      }
      const transfer: Transfer = {
        signal: attemptSignal,
        progress() {
          check();
          attemptSignal.throwIfAborted();
          clearTimeout(timer);
          timer = setTimeout(expire, interval);
        },
        complete() {
          complete = true;
          clearTimeout(timer);
        },
      };

      let delay = 2000 * attempt;
      let failure: ExportError;
      let response: Response | undefined;
      try {
        response = await fetchRequest(url, {
          method: 'GET', ...init, redirect: 'manual',
          cache: 'no-store', referrerPolicy: 'no-referrer', signal: attemptSignal,
        });
        if (response.type === 'opaqueredirect' || response.redirected ||
            (binary && response.url && response.url !== url.href) ||
            (response.status >= 300 && response.status < 400)) {
          throw new ExportError(kind === 'session' ? 'signedOut' : 'denied');
        }
        if (!response.ok) {
          delay = retryDelay(response.headers.get('Retry-After'), attempt);
          throw statusCode(response.status);
        }
        transfer.progress();
        const result = await decode(response, transfer);
        check();
        attemptSignal.throwIfAborted();
        return result;
      } catch (error) {
        check();
        requestSignal.throwIfAborted();
        if (error instanceof RangeError) throw error;
        failure = stalled.signal.aborted ? new ExportError('inactivity')
          : error instanceof ExportError ? error
          : error instanceof TypeError ? new ExportError('network') : new ExportError('schema');
      } finally {
        clearTimeout(timer);
        if (!complete) void response?.body?.cancel().catch(() => {});
      }
      const reason = failure.code === 'inactivity' || failure.code === 'network' ? failure.code : undefined;
      const retryable = failure.status === undefined ? reason !== undefined : transient.has(failure.status);
      // A public request rejected before headers may have been blocked by
      // the browser. Let the collector try the next verified source instead.
      const rejectedPublicRequest = kind === 'publicImage' && !response && reason === 'network';
      if (!retryable || rejectedPublicRequest || attempt === 3 || delay > 60_000) throw failure;
      const retry: RequestProgress = { kind, attempt, delay };
      if (failure.status !== undefined) retry.status = failure.status;
      else if (reason) retry.reason = reason;
      context.requestProgress(retry);
      await wait(delay, requestSignal);
    }
    throw new ExportError('service');
  }

  function authenticated<T>(
    path: string, kind: RequestKind, decode: (response: Response, transfer: Transfer) => Promise<T>, requestSignal = signal,
  ): Promise<T> {
    const url = new URL(path, chatOrigin);
    if (url.origin !== chatOrigin || url.username || url.password) throw new ExportError('unavailable');
    const headers = new Headers({
      Accept: kind === 'fileBytes' ? '*/*' : 'application/json',
    });
    if (path !== sessionPath && token) {
      headers.set('Authorization', 'Bearer ' + token);
      if (account) headers.set('chatgpt-account-id', account);
    }
    return request(url, kind, { headers, credentials: 'same-origin' }, decode, requestSignal);
  }

  function get(path: string, kind: RequestKind, requestSignal = signal): Promise<RecordData> {
    return authenticated(path, kind, readJson, requestSignal);
  }

  async function load(): Promise<History> {
    const session = await get(sessionPath, 'session');
    token = accessToken(session);
    if (!token) throw new ExportError('signedOut');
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
      await responseBoundary(records, signal);
      latest = { path, snapshot, anchor: await activeAnchor(records, true, signal), tree: true };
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
    const latestPage = page;
    const latestSnapshot = readSnapshot(data, chat);
    const recordOrder = new Map<string, IndexedRecord>();
    let first = indexPage(page.records, recordOrder, 0, false);
    let foundBoundary = await responseBoundary(page.records, signal);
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
      if (!foundBoundary) foundBoundary = await responseBoundary(page.records, signal);
      chunks.push(page.records);
      total += page.records.length;
      context.progress(chunks.length, total);
    }
    latest = {
      path, snapshot: latestSnapshot, anchor: await activeAnchor(latestPage.records, false, signal),
      tree: false, previous: latestPage.previous,
    };
    return { title: snapshot.title ?? 'ChatGPT', chunks: chunks.reverse() };
  }

  async function verify(): Promise<void> {
    check();
    if (!latest) throw new ExportError('history');
    const session = await get(sessionPath, 'check');
    const verifiedToken = accessToken(session);
    if (!verifiedToken || text(object(session.user)?.id) !== userId || (!userId && verifiedToken !== token)) {
      throw new ExportError('modified');
    }
    const data = await get(latest.path, 'check');
    const after = readSnapshot(data, chat);
    for (const key of ['current_node', 'conversation_id', 'update_time', 'title'] as const) {
      if (latest.snapshot[key] !== after[key]) throw new ExportError('modified');
    }
    const page = latest.tree ? undefined : asPage(data);
    const records = page?.records ?? await treeBranch(data, signal);
    if (page?.next || page?.previous !== latest.previous || records.length !== latest.anchor.length) {
      throw new ExportError('modified');
    }
    for (let index = 0; index < records.length; index++) {
      if (index % 128 === 127) await yieldToBrowser(signal);
      if (!equalJson(anchorRecord(records[index], latest.tree), latest.anchor[index])) {
        throw new ExportError('modified');
      }
    }
    context.requestProgress();
  }

  async function nativeFile(
    candidate: Pick<FileCandidate, 'locator' | 'category' | 'kind' | 'size' | 'mediaType'>,
    trackSize: (bytes: number) => void, requestSignal = signal,
  ): Promise<Blob | { blob: Blob; name: string }> {
    const { locator, kind, size, mediaType: declared } = candidate;
    const id = locator?.kind === 'native' ? locator.id : undefined;
    if (!fileId(id)) throw new ExportError('unavailable');
    requestSignal.throwIfAborted();
    if (size !== undefined && size > individualFileLimit) throw new ExportError('oversized');
    const createdDownload = candidate.category === 'created' && kind === 'download';
    // Created file cards use this conversation scope for metadata resolution.
    const params = new URLSearchParams(createdDownload
      ? { check_context_scopes_for_conversation_id: chat.id, download_intent: 'false' }
      : { conversation_id: chat.id, inline: 'false' });
    const metadata = await get('/backend-api/files/download/' + encodeURIComponent(id) + '?' + params,
      'fileMetadata', requestSignal);
    const location = estuaryLocation(metadata, id);
    const deliveredSize = whole(metadata.file_size_bytes) ? metadata.file_size_bytes : undefined;
    if (deliveredSize !== undefined && deliveredSize > individualFileLimit) throw new ExportError('oversized');
    if (size !== undefined && deliveredSize !== undefined && size !== deliveredSize) throw new ExportError('unavailable');
    return authenticated(location.href, 'fileBytes', async (response, transfer) => {
      const blob = await readBinary(response, transfer, trackSize, {
        general: kind === 'download', expectedSize: deliveredSize ?? size,
        declared: createdDownload ? mediaType(metadata.mime_type) ?? declared : declared,
      });
      const name = createdDownload
        ? text(metadata.file_name)?.trim() || dispositionFilename(response.headers.get('Content-Disposition'))
        : undefined;
      return name ? { blob, name } : blob;
    }, requestSignal);
  }

  async function sandboxFile(
    locator: Extract<FileLocator, { kind: 'sandbox' }>,
    trackSize: (bytes: number) => void, requestSignal = signal,
  ): Promise<{ blob: Blob; name: string }> {
    const { path, messageId } = locator;
    if (!validSandboxPath(path) || !/^[a-z0-9_-]{1,128}$/i.test(messageId)) throw new ExportError('unavailable');
    const params = new URLSearchParams({ message_id: messageId, sandbox_path: path });
    const metadata = await get(legacy + '/interpreter/download?' + params, 'fileMetadata', requestSignal);
    const associated = object(metadata.metadata);
    if (metadata.error != null || metadata.detail != null || metadata.metadata != null && !associated) {
      throw new ExportError('unavailable');
    }
    const location = estuaryLocation(metadata, associated?.file_id);
    const size = metadata.file_size_bytes;
    if (size != null && !whole(size)) throw new ExportError('unavailable');
    if (whole(size) && size > individualFileLimit) throw new ExportError('oversized');
    return authenticated(location.href, 'fileBytes', async (response, transfer) => {
      const blob = await readBinary(response, transfer, trackSize, {
        general: true, expectedSize: whole(size) ? size : undefined, declared: mediaType(metadata.mime_type),
      });
      return {
        blob,
        name: text(metadata.file_name)?.trim() || dispositionFilename(response.headers.get('Content-Disposition')) ||
          path.slice(path.lastIndexOf('/') + 1),
      };
    }, requestSignal);
  }

  function publicImage(value: string, trackSize: (bytes: number) => void, requestSignal = signal): Promise<Blob> {
    const url = publicImageUrl(value);
    if (!url) throw new ExportError('unavailable');
    const init = { credentials: 'omit', mode: 'cors', targetAddressSpace: 'public' } as const;
    return request(url, 'publicImage', init,
      (response, transfer) => readBinary(response, transfer, trackSize), requestSignal);
  }

  return { load, verify, nativeFile, sandboxFile, publicImage, check };
}

export function fileId(value: unknown): value is string {
  return typeof value === 'string' && /^file(?:_|-)[a-zA-Z0-9]{8,128}$/.test(value);
}

function estuaryLocation(metadata: RecordData, expectedId: unknown): URL {
  const url = typeof metadata.download_url === 'string' ? URL.parse(metadata.download_url) : null;
  const id = url?.searchParams.get('id');
  if (metadata.status !== 'success' || !url || url.origin !== chatOrigin ||
      url.username || url.password || url.hash || url.pathname !== '/backend-api/estuary/content' ||
      url.searchParams.getAll('id').length !== 1 || !id || !/^c?file[_-][a-zA-Z0-9]{8,128}$/.test(id) ||
      (expectedId != null && id !== expectedId) ||
      url.searchParams.getAll('sig').length !== 1 || !url.searchParams.get('sig')?.trim()) {
    throw new ExportError('unavailable');
  }
  return url;
}

function validSandboxPath(path: string): boolean {
  return path.startsWith('/mnt/data/') && !/[\\\p{Cc}\p{Cs}]|%2f|%5c/iu.test(path) &&
    path.slice('/mnt/data/'.length).split('/').every(segment =>
      Boolean(segment) && !/^(?:\.|%2e){1,2}$/i.test(segment));
}

export function sandboxPath(url: string): string | undefined {
  // Accept the path form and an empty URI authority. Never discard a host.
  const raw = /^sandbox:(?:\/\/)?(\/mnt\/data\/[^?#]+)$/i.exec(url)?.[1];
  if (!raw) return;
  try {
    const path = decodeURIComponent(raw);
    return validSandboxPath(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

function dispositionFilename(value: string | null): string | undefined {
  if (!value) return;
  const encoded = /;\s*filename\*=utf-8'[^']*'([^;\s]+)/i.exec(value)?.[1];
  if (encoded) {
    try { return decodeURIComponent(encoded); }
    catch { /* Fall back to the plain filename parameter when present. */ }
  }
  const plain = /;\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/i.exec(value);
  return plain?.[1]?.replace(/\\(["\\])/g, '$1') ?? plain?.[2];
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

export function mediaType(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const type = value.split(';', 1)[0]?.trim().toLowerCase();
  return type && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type) ? type : undefined;
}

function headerSize(value: string | null): number | undefined {
  return value !== null && /^\d+$/.test(value) ? Number(value) : undefined;
}

interface Transfer {
  signal: AbortSignal;
  progress(): void;
  complete(): void;
}

async function readBody(response: Response, transfer: Transfer, consume: (chunk: Uint8Array) => void): Promise<void> {
  const reader = response.body?.getReader();
  if (reader) {
    const { signal } = transfer;
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      for (;;) {
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        if (!value.byteLength) continue;
        transfer.progress();
        consume(value);
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
  }
  transfer.complete();
}

async function readJson(response: Response, transfer: Transfer): Promise<RecordData> {
  const decoder = new TextDecoder();
  const fragments: string[] = [];
  await readBody(response, transfer, chunk => {
    fragments.push(decoder.decode(chunk, { stream: true }));
  });
  fragments.push(decoder.decode());
  return responseObject(JSON.parse(fragments.join('')));
}

async function readBinary(
  response: Response, transfer: Transfer, trackSize: (bytes: number) => void,
  native?: { general: boolean; expectedSize: number | undefined; declared: string | undefined },
): Promise<Blob> {
  const type = mediaType(response.headers.get('Content-Type'));
  const encoding = response.headers.get('Content-Encoding')?.trim().toLowerCase();
  const length = !encoding || encoding === 'identity' ? headerSize(response.headers.get('Content-Length')) : undefined;
  const expected = native?.expectedSize ?? length;
  const disposition = /^attachment(?:\s*;|$)/i.test(response.headers.get('Content-Disposition')?.trim() ?? '');
  const ambiguousType = type && /^(?:text\/|application\/(?:problem\+json|json|xhtml\+xml|xml)$)/.test(type);
  const specificType = type && type !== 'application/octet-stream' ? type : undefined;
  const declared = native?.declared;
  // An HTML/JSON/text response can also be an API error. Require corroborating
  // file metadata or an explicit attachment response before saving it.
  const ambiguous = native?.general && ambiguousType &&
    (declared && declared !== 'application/octet-stream' && declared !== type ||
      !disposition && native.expectedSize === undefined);
  const emptyAllowed = native?.general && (native.expectedSize === 0 || disposition && length === 0);

  let saved = false;
  try {
    trackSize(0);
    if (length !== undefined && length > individualFileLimit) throw new ExportError('oversized');
    if (response.status !== 200 || response.headers.has('Content-Range') || ambiguous ||
        native?.expectedSize !== undefined && length !== undefined && length !== expected ||
        !response.body && !emptyAllowed) throw new ExportError('unavailable');
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let bytes = 0;
    await readBody(response, transfer, value => {
      bytes += value.byteLength;
      if (bytes > individualFileLimit) throw new ExportError('oversized');
      if (expected !== undefined && bytes > expected) throw new ExportError('unavailable');
      trackSize(bytes);
      // Fetch byte streams normally supply ArrayBuffer-backed chunks.
      chunks.push(value.buffer instanceof ArrayBuffer
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value));
    });
    if (expected !== undefined && bytes !== expected || !bytes && !emptyAllowed) throw new ExportError('unavailable');
    const blob = new Blob(chunks, { type: specificType ?? declared ?? type ?? '' });
    saved = true;
    return blob;
  } finally {
    if (!saved) trackSize(0);
  }
}
