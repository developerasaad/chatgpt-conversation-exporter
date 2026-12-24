// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import type { FileWarnings } from '../export/files.ts';
import {
  archiveEntryLimit, chatOrigin, errorCode, fileLimit, object, safeFilename, savedChat, text, whole, type ErrorCode,
} from './model.ts';

const requestKinds = ['session', 'latest', 'older', 'check', 'fileMetadata', 'fileBytes', 'publicImage'] as const;
export type RequestKind = typeof requestKinds[number];
export interface RequestProgress {
  kind: RequestKind;
  attempt: number;
  delay?: number;
  status?: number;
  reason?: 'network' | 'timeout' | 'inactivity';
}

export type Progress =
  | { stage: 'retrieving'; pages: number; records: number; request?: RequestProgress }
  | { stage: 'processing' }
  | { stage: 'files'; done: number; total: number; request?: RequestProgress }
  | { stage: 'formatting'; packaging?: true; checking?: true; request?: RequestProgress };

export interface FileInfo {
  name: string;
  size: number;
  exchanges: number;
  messages: number;
  files: number;
  warnings: FileWarnings;
}
export interface Source { tabId: number; url: string; documentId?: string }
export interface BoundSource extends Source { documentId: string }

export type JobState =
  | { stage: 'validating' }
  | Progress
  | { stage: 'downloading'; browserId?: number; url: string; cancelling?: true }
  | { stage: 'completed' | 'warnings' }
  | { stage: 'failed'; error: ErrorCode }
  | { stage: 'cancelled' };

export const jobSchema = 3;

export interface Job {
  schema: typeof jobSchema;
  id: string;
  source: Source;
  state: JobState;
  file?: FileInfo;
}
export type DisplayJob = Pick<Job, 'id' | 'file'> & {
  state: Exclude<JobState, { stage: 'downloading' }> | { stage: 'downloading'; cancelling?: true };
};

export function active(state: JobState | DisplayJob['state']): boolean {
  return !['completed', 'warnings', 'failed', 'cancelled'].includes(state.stage);
}

export function jobId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}
export function boundSource(value: unknown): BoundSource | undefined {
  const data = object(value);
  const chat = savedChat(data?.url);
  const documentId = text(data?.documentId);
  if (!whole(data?.tabId) || !chat || !documentId) return;
  return { tabId: data.tabId, url: chat.url, documentId };
}

export function fromCoordinator(extensionId: string, sender: chrome.runtime.MessageSender): boolean {
  return sender.id === extensionId && !sender.tab && !sender.documentId &&
    (sender.url === undefined || sender.url === 'chrome-extension://' + extensionId + '/background/service-worker.js');
}

export function sameSource(source: BoundSource, sender: chrome.runtime.MessageSender, conversationUrl: unknown): boolean {
  // Chrome can retain the isolated context's original sender.url across pushState.
  return sender.origin === chatOrigin && sender.tab?.id === source.tabId &&
    sender.frameId === 0 && sender.documentId === source.documentId && conversationUrl === source.url &&
    (!sender.documentLifecycle || sender.documentLifecycle === 'active');
}

function requestFrom(value: unknown): RequestProgress | undefined {
  const data = object(value);
  const kind = requestKinds.find(item => item === data?.kind);
  if (!kind || !whole(data?.attempt) || data.attempt < 1 || data.attempt > 3) return;
  const request: RequestProgress = { kind, attempt: data.attempt };
  if (data.delay !== undefined) {
    if (!whole(data.delay) || data.delay > 60_000) return;
    request.delay = data.delay;
  }
  if (data.status !== undefined) {
    if (!whole(data.status) || data.status < 400 || data.status > 599) return;
    request.status = data.status;
  }
  if (data.reason !== undefined) {
    if (request.status !== undefined || request.delay === undefined ||
        (data.reason !== 'network' && data.reason !== 'timeout' && data.reason !== 'inactivity')) return;
    request.reason = data.reason;
  }
  return request;
}

export function progressFrom(value: unknown): Progress | undefined {
  const data = object(value);
  switch (data?.stage) {
    case 'retrieving':
    case 'formatting': {
      const request = requestFrom(data.request);
      if (data.request !== undefined && !request) return;
      if (request && (data.stage === 'retrieving' ? !['session', 'latest', 'older'].includes(request.kind)
        : request.kind !== 'check' || data.checking !== true)) return;
      if (data.stage === 'retrieving') {
        if (whole(data.pages) && whole(data.records)) return {
          stage: 'retrieving', pages: data.pages, records: data.records, ...(request ? { request } : {}),
        };
        return;
      }
      if ((data.packaging !== undefined && data.packaging !== true) ||
          (data.checking !== undefined && data.checking !== true) || (data.packaging && data.checking)) return;
      return {
        stage: 'formatting', ...(data.packaging ? { packaging: true } : {}),
        ...(data.checking ? { checking: true } : {}), ...(request ? { request } : {}),
      };
    }
    case 'processing': return { stage: 'processing' };
    case 'files': {
      const request = requestFrom(data.request);
      if (data.request !== undefined && request?.kind !== 'fileBytes' &&
          request?.kind !== 'fileMetadata' && request?.kind !== 'publicImage') return;
      if (whole(data.done) && whole(data.total) && data.total > 0 && data.done <= data.total) {
        return { stage: 'files', done: data.done, total: data.total, ...(request ? { request } : {}) };
      }
      return;
    }
    default: return;
  }
}

export function fileFrom(value: unknown): FileInfo | undefined {
  const data = object(value);
  const warnings = object(data?.warnings);
  if (!safeFilename(data?.name) || !whole(data.size) || data.size === 0 || data.size > fileLimit ||
      !whole(data.exchanges) || !whole(data.messages) || data.messages === 0 || data.exchanges > data.messages ||
      !whole(data.files) || data.files >= archiveEntryLimit || (data.files > 0) !== data.name.endsWith('.zip') ||
      !whole(warnings?.missing) || !whole(warnings.unsupported) || !whole(warnings.placement) ||
      !whole(warnings.oversized) || warnings.oversized > warnings.missing ||
      !whole(warnings.preview) || !whole(warnings.rendition) || warnings.preview + warnings.rendition > data.files) return;
  return {
    name: data.name, size: data.size, exchanges: data.exchanges, messages: data.messages, files: data.files,
    warnings: {
      missing: warnings.missing, unsupported: warnings.unsupported, placement: warnings.placement,
      oversized: warnings.oversized, preview: warnings.preview, rendition: warnings.rendition,
    },
  };
}

export function storedJob(value: unknown): Job | undefined {
  const data = object(value);
  const binding = object(data?.source);
  const chat = savedChat(binding?.url);
  if (!jobId(data?.id) || !whole(binding?.tabId) || !chat) return;
  const source = boundSource(binding) ?? { tabId: binding.tabId, url: chat.url };
  const file = fileFrom(data.file);
  const raw = object(data.state);
  if (data.schema !== jobSchema && ['completed', 'warnings', 'failed', 'cancelled'].some(stage => stage === raw?.stage)) return;
  let state: JobState | undefined;
  if (data.schema === jobSchema && (data.file === undefined || file)) {
    switch (raw?.stage) {
      case 'validating':
      case 'cancelled': state = { stage: raw.stage }; break;
      case 'completed':
      case 'warnings':
        if (file) state = { stage: raw.stage };
        break;
      case 'failed':
        if (errorCode(raw.error)) state = { stage: 'failed', error: raw.error };
        break;
      case 'downloading': {
        const url = text(raw.url);
        if (file && url?.startsWith('blob:chrome-extension://') &&
            (raw.browserId === undefined || whole(raw.browserId)) &&
            (raw.cancelling === undefined || raw.cancelling === true)) {
          state = { stage: 'downloading', url, ...(whole(raw.browserId) ? { browserId: raw.browserId } : {}),
            ...(raw.cancelling ? { cancelling: true } : {}) };
        }
        break;
      }
      default: state = progressFrom(raw);
    }
  }
  return {
    schema: jobSchema, id: data.id, source, state: state ?? { stage: 'failed', error: 'interrupted' },
    ...(state && file ? { file } : {}),
  };
}

export function display(job: Job): DisplayJob {
  const { id, state, file } = job;
  const visible = state.stage === 'downloading'
    ? { stage: state.stage, ...(state.cancelling ? { cancelling: true as const } : {}) } : state;
  return { id, state: visible, ...(file ? { file } : {}) };
}

export const jobKey = 'exportJob';
export const preferencesKey = 'exportPreferences';
export const popupPage = 'popup/index.html';
export const downloadPage = 'offscreen/index.html';
