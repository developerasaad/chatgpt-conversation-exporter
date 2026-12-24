// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
export const chatOrigin = 'https://chatgpt.com';
export const formats = ['txt', 'md', 'json', 'html'] as const;
export const ranges = ['all', '10', '20', '50', 'custom'] as const;

export type Format = typeof formats[number];
export type Range = { kind: 'all' | '10' | '20' | '50' } | { kind: 'custom'; count: string };
export const imageCategories = ['uploaded', 'generated', 'referenced'] as const;
export type ImageSelection = Record<Asset['category'], boolean>;

export interface Options {
  format: Format;
  range: Range;
  images: ImageSelection;
}

export const defaults: Options = {
  format: 'txt', range: { kind: 'all' }, images: { uploaded: false, generated: false, referenced: false },
};

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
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

export function optionsFrom(value: unknown): Options | undefined {
  const data = object(value);
  const range = object(data?.range);
  const format = formats.find(item => item === data?.format);
  const kind = ranges.find(item => item === range?.kind);
  const { uploaded, generated, referenced } = object(data?.images) ?? {};
  if (!format || !kind || typeof uploaded !== 'boolean' ||
      typeof generated !== 'boolean' || typeof referenced !== 'boolean') return;
  const images = { uploaded, generated, referenced };
  if (kind !== 'custom') return { format, range: { kind }, images };
  const count = customCount(range?.count);
  return count === undefined ? undefined : { format, range: { kind, count: String(count) }, images };
}

export function preferencesFrom(value: unknown): Options | undefined {
  const data = object(value);
  const enabled = data?.images === true;
  return optionsFrom(data) ?? optionsFrom({
    ...data, images: { uploaded: enabled, generated: enabled, referenced: enabled },
  });
}

export function includesImages(selection: ImageSelection): boolean {
  return imageCategories.some(category => selection[category]);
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
interface PartPlacement { join?: true }
export interface TextPart extends PartPlacement { type: 'text'; text: string; literal?: true }
export interface Marker extends PartPlacement {
  type: 'marker';
  reason: 'omitted' | 'unavailable' | 'unsupported';
  description?: string;
}
export interface ImageReference extends PartPlacement { type: 'image'; path: string }
export type Part = TextPart | Marker | ImageReference;
export interface Asset extends PartPlacement {
  type: 'asset';
  category: typeof imageCategories[number];
  id?: string;
  url?: string;
  rendition?: string;
  preview?: string;
  boundary?: true;
  caption?: string;
  provenance?: string;
}
export type SourcePart = TextPart | Marker | Asset;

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
  timeout: 'ChatGPT did not respond in time. Try again.',
  rateLimit: 'ChatGPT is rate limiting requests. Wait a moment and try again.',
  service: 'ChatGPT could not complete a request. Try again later.',
  schema: 'ChatGPT returned an unrecognized conversation format. No file was created.',
  history: 'The active conversation history was incomplete or inconsistent. Try again after it finishes updating.',
  empty: 'There are no eligible messages in this range.',
  image: 'The image could not be retrieved.',
  imageStall: 'The image stopped sending data.',
  imageDeadline: 'The image exceeded the total download time limit.',
  size: 'The export exceeded a file or memory limit. Try a smaller range or disable images.',
  file: 'The export file could not be prepared. Try a smaller range or disable images.',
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

export function filename(title: string, range: Range, extension: Format | 'zip'): string {
  const count = rangeCount(range);
  const suffix = (count === undefined ? '' : '-last-' + count) + '.' + extension;
  let base = title.normalize('NFC').replace(/[\\/:*?"<>|\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '')
    .trim().replace(/^\.+|[. ]+$/g, '').trim();
  const encoder = new TextEncoder();
  let shortened = '';
  let bytes = 0;
  for (const character of base) {
    bytes += encoder.encode(character).byteLength;
    if (bytes + suffix.length > 180) break;
    shortened += character;
  }
  base = shortened.trimEnd().replace(/[. ]+$/g, '');
  if (!base || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(base)) base = 'ChatGPT';
  return base + suffix;
}

export function safeFilename(value: unknown): value is string {
  return typeof value === 'string' && /\.(?:txt|md|json|html|zip)$/.test(value) &&
    new TextEncoder().encode(value).byteLength <= 180 && !value.startsWith('.') &&
    !/[\\/:*?"<>|\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(value);
}
