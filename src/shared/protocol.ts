// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import type { RequestProgress } from '../conversation/acquisition.ts';
import type { Warnings } from '../export/images.ts';
import { fileLimit, object, safeFilename, savedChat, text, whole, type ErrorCode } from './model.ts';

export type Progress =
  | { stage: 'retrieving'; pages: number; records: number; request?: RequestProgress }
  | { stage: 'processing' }
  | { stage: 'images'; done: number; total: number; request?: RequestProgress }
  | { stage: 'formatting'; packaging?: true; checking?: true; request?: RequestProgress };

export interface FileInfo {
  name: string;
  size: number;
  exchanges: number;
  messages: number;
  images: number;
  warnings: Warnings;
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

export interface Job {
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

export function sameSource(source: BoundSource, sender: chrome.runtime.MessageSender): boolean {
  return sender.tab?.id === source.tabId && sender.frameId === 0 && sender.documentId === source.documentId &&
    savedChat(sender.url)?.url === source.url &&
    (!sender.documentLifecycle || sender.documentLifecycle === 'active');
}

function requestFrom(value: unknown): RequestProgress | undefined {
  const data = object(value);
  const kind = (['session', 'latest', 'older', 'check', 'imageMetadata', 'image', 'publicImage'] as const).find(item => item === data?.kind);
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
    case 'images': {
      const request = requestFrom(data.request);
      if (data.request !== undefined && request?.kind !== 'image' &&
          request?.kind !== 'imageMetadata' && request?.kind !== 'publicImage') return;
      if (whole(data.done) && whole(data.total) && data.total > 0 && data.done <= data.total) {
        return { stage: 'images', done: data.done, total: data.total, ...(request ? { request } : {}) };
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
      !whole(data.images) || (data.images > 0) !== data.name.endsWith('.zip') ||
      !whole(warnings?.missing) || !whole(warnings.unsupported) || !whole(warnings.placement) || (warnings.preview !== undefined && !whole(warnings.preview))) return;
  return {
    name: data.name, size: data.size, exchanges: data.exchanges, messages: data.messages, images: data.images,
    warnings: { missing: warnings.missing, unsupported: warnings.unsupported, placement: warnings.placement, preview: warnings.preview ?? 0 },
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
