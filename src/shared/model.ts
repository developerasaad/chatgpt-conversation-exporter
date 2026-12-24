// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
export const chatOrigin = 'https://chatgpt.com';
export const formats = ['txt', 'md', 'json', 'html'] as const;
export const ranges = ['all', '10', '20', '50', 'custom'] as const;

export type Format = typeof formats[number];
export type Range = { kind: 'all' | '10' | '20' | '50' } | { kind: 'custom'; count: string };
export const fileCategories = ['attachments', 'created', 'web'] as const;
export type FileCategory = typeof fileCategories[number];
export type FileSelection = Record<FileCategory, boolean>;

export interface Options {
  format: Format;
  range: Range;
  files: FileSelection;
}

export const defaults: Options = {
  format: 'txt', range: { kind: 'all' }, files: { attachments: false, created: false, web: false },
};

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => equalJson(item, right[index]));
  }
  const a = object(left);
  const b = object(right);
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && equalJson(a[key], b[key]));
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function whole(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function customCount(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return;
  const count = Number(value);
  return whole(count) && count > 0 ? count : undefined;
}

function fileSelection(value: unknown): FileSelection | undefined {
  const data = object(value);
  if (!data || Object.hasOwn(data, 'generated')) return;
  const { attachments, created, web } = data;
  if (typeof attachments !== 'boolean' || typeof created !== 'boolean' || typeof web !== 'boolean') return;
  return { attachments, created, web };
}

export function optionsFrom(value: unknown): Options | undefined {
  const data = object(value);
  const range = object(data?.range);
  const format = formats.find(item => item === data?.format);
  const kind = ranges.find(item => item === range?.kind);
  const files = fileSelection(data?.files);
  if (!format || !kind || !files || Object.hasOwn(data ?? {}, 'images')) return;
  if (kind !== 'custom') return { format, range: { kind }, files };
  const count = customCount(range?.count);
  return count === undefined ? undefined : { format, range: { kind, count: String(count) }, files };
}

export function preferencesFrom(value: unknown): Options | undefined {
  const data = object(value);
  const saved = object(data?.files);
  const legacy = data?.images;
  const old = object(legacy);
  let files = fileSelection(saved);
  if (!files && data && Object.hasOwn(data, 'files')) {
    if (saved && !Object.hasOwn(saved, 'created') && typeof saved.generated === 'boolean' &&
        typeof saved.attachments === 'boolean' && typeof saved.web === 'boolean') {
      files = { attachments: saved.attachments, created: false, web: saved.web };
    }
  } else if (!files) {
    if (typeof legacy === 'boolean') files = { ...defaults.files, web: legacy };
    else if (typeof old?.uploaded === 'boolean' && typeof old.generated === 'boolean' && typeof old.referenced === 'boolean') {
      files = { ...defaults.files, web: old.referenced };
    }
  }
  return optionsFrom({ format: data?.format, range: data?.range, files: files ?? defaults.files });
}

export function includesFiles(selection: FileSelection): boolean {
  return fileCategories.some(category => selection[category]);
}

export function rangeCount(range: Range): number | undefined {
  if (range.kind === 'all') return;
  return range.kind === 'custom' ? customCount(range.count) : Number(range.kind);
}

export interface Chat { id: string; url: string }
export function savedChat(value: unknown): Chat | undefined {
  if (typeof value !== 'string') return;
  const url = URL.parse(value);
  if (url?.origin !== chatOrigin || url.username || url.password ||
      url.searchParams.getAll('temporary-chat').includes('true')) return;
  const id = /^\/(?:g\/[a-zA-Z0-9-]+\/)?c\/([a-zA-Z0-9-]+)\/?$/.exec(url.pathname)?.[1];
  return id ? { id, url: url.origin + url.pathname } : undefined;
}

export type Role = 'user' | 'assistant';
export const internalContentTypes: ReadonlySet<string> = new Set([
  'user_editable_context', 'model_editable_context', 'thoughts', 'reasoning_recap',
  'tether_browsing_display', 'tether_browsing_code', 'execution_output', 'system_error',
]);

export function hiddenMessage(metadata?: Record<string, unknown>): boolean {
  return Boolean(metadata?.is_visually_hidden_from_conversation || metadata?.is_user_system_message ||
    metadata?.is_redacted || metadata?.is_thinking_preamble_message);
}

interface PartPlacement { join?: true }
export interface TextPart extends PartPlacement { type: 'text'; text: string; literal?: true }
export interface Marker extends PartPlacement {
  type: 'marker';
  reason: 'omitted' | 'unavailable' | 'unsupported';
  description?: string;
}
export interface FileReference extends PartPlacement {
  type: 'file';
  category: FileCategory;
  path: string;
  name: string;
  mediaType?: string;
  presentation: 'image' | 'link';
}
export interface CollectedFile {
  category: FileCategory;
  path: string;
  blob: Blob;
  mediaType?: string;
  presentation: FileReference['presentation'];
}
export type Part = TextPart | Marker | FileReference;
export type FileLocator =
  | { kind: 'native'; id: string }
  | { kind: 'sandbox'; messageId: string; path: string }
  | { kind: 'web'; url: string };
export interface FileCandidate extends PartPlacement {
  type: 'candidate';
  category: FileCategory;
  kind: 'download' | 'image';
  locator?: FileLocator;
  name?: string;
  label?: string;
  mediaType?: string;
  size?: number;
  rendition?: string;
  preview?: string;
  boundary?: true;
  caption?: string;
  provenance?: string;
}
export type SourcePart = TextPart | Marker | FileCandidate;

export interface Message<P = Part> { role: Role; parts: P[] }
export interface Exchange<P = Part> { user: Message<P> | null; assistants: Message<P>[] }
export interface Conversation<P = Part> { title: string; exchanges: Exchange<P>[] }

export function* messages<P>(conversation: Conversation<P>): IterableIterator<Message<P>> {
  for (const exchange of conversation.exchanges) {
    if (exchange.user) yield exchange.user;
    yield* exchange.assistants;
  }
}

export const errors = {
  unsupported: 'Open a saved conversation on chatgpt.com, then try again.',
  options: 'Choose a format and enter a positive whole number for a custom range.',
  busy: 'An export is already running.',
  signedOut: 'Sign in to ChatGPT in the source tab, then try again.',
  denied: 'ChatGPT denied access. Open a conversation you can access, then try again.',
  inaccessible: 'This conversation is unavailable. Open a saved conversation you can access.',
  changed: 'The source chat changed or closed. Reopen it and try again.',
  modified: 'The conversation or account changed. Finish or stop any response, then retry.',
  network: 'ChatGPT could not be reached. Check your connection and try again.',
  inactivity: 'The request stopped receiving data. Try again.',
  rateLimit: 'ChatGPT is rate limiting requests. Wait a moment and try again.',
  service: 'ChatGPT could not complete a request. Try again later.',
  schema: 'ChatGPT returned an unrecognized conversation format. No file was created.',
  history: 'The active conversation history was incomplete or inconsistent. Try again after it finishes updating.',
  empty: 'There are no eligible messages in this range.',
  unavailable: 'The file could not be retrieved.',
  oversized: 'The file exceeds the 64 MiB limit.',
  size: 'The export exceeded a file or memory limit. Try a smaller range or turn off some file categories.',
  file: 'The export file could not be prepared. Try a smaller range or turn off some file categories.',
  interrupted: 'The export was interrupted. Keep the source tab open and try again.',
  download: 'Chrome could not finish the download. Check its Downloads page and try again.',
} as const;

export type ErrorCode = keyof typeof errors;
export function errorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(errors, value);
}
export class ExportError extends Error {
  readonly code: ErrorCode;
  readonly status: number | undefined;

  constructor(code: ErrorCode, status?: number) {
    super(errors[code]);
    this.code = code;
    this.status = status;
  }
}
export function failureCode(error: unknown, fallback: ErrorCode): ErrorCode {
  if (error instanceof ExportError) return error.code;
  return error instanceof RangeError ? 'size' : fallback;
}

export function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function yieldToBrowser(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
  else await pause(0, signal);
  signal.throwIfAborted();
}

export const fileLimit = 256 * 1024 * 1024;
export const individualFileLimit = 64 * 1024 * 1024;
export const archiveEntryLimit = 65_535;

const unsafeCharacters = /[\\/:*?"<>|\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u;
const reservedName = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;
const encoder = new TextEncoder();
const filenameLimit = 180;

export function cleanBasename(value: string): string {
  return value.normalize('NFC').replace(new RegExp(unsafeCharacters.source, 'gu'), '')
    .trim().replace(/^\.+|[. ]+$/g, '').trim();
}

export function portableBasename(value: string, suffix: string, fallback: string): string {
  if (value && safeBasename(value + suffix)) return value + suffix;
  let base = '';
  let bytes = encoder.encode(suffix).length;
  for (const character of value) {
    bytes += encoder.encode(character).length;
    if (bytes > filenameLimit) break;
    base += character;
  }
  base = base.replace(/[. ]+$/g, '');
  return (base && !reservedName.test(base + suffix) ? base : fallback) + suffix;
}

export function safeBasename(value: string): boolean {
  return Boolean(value) && value === value.normalize('NFC') && value === value.trim() &&
    encoder.encode(value).byteLength <= filenameLimit && !value.startsWith('.') &&
    !value.endsWith('.') && !unsafeCharacters.test(value) && !reservedName.test(value);
}

export function filename(title: string, range: Range, extension: Format | 'zip'): string {
  const count = rangeCount(range);
  const suffix = (count === undefined ? '' : '-last-' + count) + '.' + extension;
  const base = cleanBasename(title);
  return portableBasename(reservedName.test(base) ? '' : base, suffix, 'ChatGPT');
}

export function safeFilename(value: unknown): value is string {
  return typeof value === 'string' && /\.(?:txt|md|json|html|zip)$/.test(value) && safeBasename(value);
}
