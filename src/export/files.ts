// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { fileId, publicImageUrl, type createAcquisition } from '../conversation/acquisition.ts';
import {
  archiveEntryLimit, cleanBasename, ExportError, fileLimit, includesFiles, individualFileLimit, messages, portableBasename,
  safeBasename, yieldToBrowser, type CollectedFile, type Conversation, type FileCandidate, type FileCategory,
  type FileReference, type FileSelection, type Message, type Part, type SourcePart,
} from '../shared/model.ts';

export interface FileWarnings {
  unsupported: number;
  missing: number;
  oversized: number;
  placement: number;
  rendition: number;
  preview: number;
}

const imageTypes = {
  png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
} as const;
type ImageExtension = keyof typeof imageTypes;
const knownExtensions = new Map([
  ...Object.entries(imageTypes).map(([extension, type]): [string, string] => [type, extension]),
  ['image/svg+xml', 'svg'], ['image/tiff', 'tiff'], ['image/heic', 'heic'], ['image/heif', 'heif'],
  ['application/pdf', 'pdf'], ['application/zip', 'zip'], ['application/json', 'json'],
  ['text/plain', 'txt'], ['text/csv', 'csv'], ['text/html', 'html'], ['text/markdown', 'md'],
  ['audio/mpeg', 'mp3'], ['audio/wav', 'wav'], ['video/mp4', 'mp4'], ['video/webm', 'webm'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
]);

export function archivePath(path: string, category: FileCategory): boolean {
  const [root, folder, name, ...rest] = path.split('/');
  if (root !== 'files' || folder !== category || !name || rest.length || !safeBasename(name)) return false;
  if (category === 'attachments') return true;
  if (category !== 'generated' && category !== 'web') return false;
  const index = /^image-(\d{3,5})\.(?:png|jpg|gif|webp|avif|bmp)$/.exec(name)?.[1];
  const number = Number(index);
  return number > 0 && number < archiveEntryLimit && index === String(number).padStart(3, '0');
}

export function archiveUrl(path: string, category: FileCategory): string {
  if (!archivePath(path, category)) throw new ExportError('file');
  return path.split('/').map(segment => encodeURIComponent(segment)
    .replace(/[!'()*]/g, character => '%' + character.charCodeAt(0).toString(16).toUpperCase())).join('/');
}

export function archiveKey(path: string): string {
  return path.normalize('NFC').toUpperCase().toLowerCase();
}

function displayName(candidate: FileCandidate): string | undefined {
  return candidate.name?.split(/[\\/]/u).at(-1)
    ?.replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, '').trim() || undefined;
}

function attachmentPath(
  name: string | undefined, number: string, type: string | undefined, paths: Set<string>, suffixes: Map<string, number>,
): string {
  const fallback = 'attachment-' + number;
  const original = cleanBasename(name ?? '');
  const dot = original.lastIndexOf('.');
  const extension = dot > 0 && new TextEncoder().encode(original.slice(dot)).length <= 32 ? original.slice(dot) : '';
  const known = type && knownExtensions.get(type);
  const base = extension ? original.slice(0, dot) : original;
  const proposed = portableBasename(base, extension, '');
  const unnamed = proposed === extension;
  const suffix = extension || (unnamed && known ? '.' + known : '');
  const first = unnamed ? fallback + suffix : proposed;
  const key = archiveKey(first);
  let path = 'files/attachments/' + first;
  if (paths.has(archiveKey(path))) {
    // Keep the same stem when its unsuffixed form had to use the fallback.
    const stem = suffix ? first.slice(0, -suffix.length) : first;
    let index = suffixes.get(key) ?? 2;
    do {
      path = 'files/attachments/' + portableBasename(stem, ' (' + index++ + ')' + suffix, fallback);
    } while (paths.has(archiveKey(path)));
    suffixes.set(key, index);
  }
  return path;
}

async function imageExtension(blob: Blob): Promise<ImageExtension | undefined> {
  const data = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const ascii = (offset: number, length: number) =>
    String.fromCharCode(...data.subarray(offset, offset + length));
  const generic = !blob.type || blob.type === 'application/octet-stream';
  const valid = (...types: string[]) => generic || types.includes(blob.type);

  if (valid('image/png') && blob.size >= 45 &&
      data[0] === 137 && ascii(1, 7) === 'PNG\r\n\x1a\n' && ascii(12, 4) === 'IHDR') return 'png';
  if (valid('image/jpeg') && blob.size >= 16 &&
      data[0] === 255 && data[1] === 216 && data[2] === 255) return 'jpg';
  if (valid('image/gif') && blob.size >= 14 &&
      (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'gif';
  if (valid('image/webp') && blob.size >= 20 && ascii(0, 4) === 'RIFF' &&
      ascii(8, 4) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(ascii(12, 4))) return 'webp';
  if (valid('image/avif') && blob.size >= 24 && ascii(4, 4) === 'ftyp') {
    const boxSize = new DataView(data.buffer).getUint32(0);
    if (boxSize >= 16 && boxSize <= blob.size) {
      if (['avif', 'avis'].includes(ascii(8, 4))) return 'avif';
      for (let position = 16; position + 4 <= Math.min(data.length, boxSize); position += 4) {
        if (['avif', 'avis'].includes(ascii(position, 4))) return 'avif';
      }
    }
  }
  if (valid('image/bmp', 'image/x-ms-bmp') && blob.size >= 26 && ascii(0, 2) === 'BM' &&
      new DataView(data.buffer).getUint32(2, true) === blob.size) return 'bmp';
  return undefined;
}

type Acquisition = Pick<ReturnType<typeof createAcquisition>, 'nativeFile' | 'publicImage' | 'check'>;
interface AcquiredFile {
  blob: Blob;
  extension?: ImageExtension;
  fallback?: 'rendition' | 'preview';
}
type Outcome = AcquiredFile | 'oversized' | 'unavailable';

function identity(candidate: FileCandidate): string | undefined {
  const source = fileId(candidate.id) ? 'native:' + candidate.id : candidate.category === 'web'
    ? publicImageUrl(candidate.url)?.href ?? publicImageUrl(candidate.rendition)?.href ?? publicImageUrl(candidate.preview)?.href
    : undefined;
  return source === undefined ? undefined : candidate.category + ':' + source;
}

export async function collectFiles(
  conversation: Conversation<SourcePart>, selection: FileSelection, source: Acquisition, signal: AbortSignal,
  progress: (done: number, total: number) => void,
): Promise<{ conversation: Conversation; files: CollectedFile[]; warnings: FileWarnings }> {
  const warnings: FileWarnings = { unsupported: 0, missing: 0, oversized: 0, placement: 0, rendition: 0, preview: 0 };
  const candidates = new Map<string, FileCandidate>();
  let unresolvable = 0;
  let processed = 0;
  for (const message of messages(conversation)) {
    if (++processed % 128 === 0) {
      await yieldToBrowser(signal);
      source.check();
    }
    for (const part of message.parts) {
      if (part.type === 'marker' && part.reason === 'unsupported') warnings.unsupported++;
      if (part.type !== 'candidate' || !selection[part.category]) continue;
      if (part.boundary) warnings.placement++;
      const key = identity(part);
      if (!key) {
        unresolvable++;
        continue;
      }
      const previous = candidates.get(key);
      if (!previous) {
        candidates.set(key, { ...part });
      } else if (part.category === 'web') {
        if (part.rendition && !previous.rendition) previous.rendition = part.rendition;
        if (part.preview && !previous.preview) previous.preview = part.preview;
      } else if (part.category === 'attachments') {
        if (part.size !== undefined && previous.size === undefined) previous.size = part.size;
        if (part.mediaType && !previous.mediaType) previous.mediaType = part.mediaType;
        if (part.name && !previous.name) previous.name = part.name;
      }
    }
  }

  const files: CollectedFile[] = [];
  const resolved = new Map<string, CollectedFile | 'oversized'>();
  const total = candidates.size + unresolvable;
  if (total) {
    const queue = [...candidates];
    candidates.clear();
    const results: Outcome[] = [];
    const controller = new AbortController();
    const transferSignal = AbortSignal.any([signal, controller.signal]);
    let done = unresolvable;
    let next = 0;
    let bytes = 0;
    let saved = 0;
    warnings.missing = unresolvable;
    progress(done, total);

    async function worker(): Promise<void> {
      let pendingBytes = 0;
      function trackSize(size: number) {
        const combined = bytes + size - pendingBytes;
        if (combined > fileLimit) throw new ExportError('size');
        bytes = combined;
        pendingBytes = size;
      }
      try {
        while (next < queue.length) {
          transferSignal.throwIfAborted();
          source.check();
          const index = next++;
          const entry = queue[index];
          if (!entry) throw new ExportError('file');
          const [, candidate] = entry;
          let oversized = candidate.size !== undefined && candidate.size > individualFileLimit;
          async function read(fetch: () => Promise<Blob>, fallback?: 'rendition' | 'preview'): Promise<AcquiredFile | undefined> {
            try {
              const blob = await fetch();
              const extension = await imageExtension(blob);
              transferSignal.throwIfAborted();
              source.check();
              if (candidate.category === 'attachments' || extension) {
                pendingBytes = 0; // This reservation now belongs to the saved entry.
                return { blob, ...(extension ? { extension } : {}), ...(fallback ? { fallback } : {}) };
              }
            } catch (error) {
              transferSignal.throwIfAborted();
              source.check();
              if (error instanceof RangeError ||
                  error instanceof ExportError && ['changed', 'modified', 'size'].includes(error.code)) throw error;
              if (!(error instanceof ExportError)) throw error;
              if (error.code === 'oversized') oversized = true;
            }
            trackSize(0);
            return undefined;
          }
          const { id, url, rendition, preview } = candidate;
          let result = fileId(id) ? await read(() => source.nativeFile(candidate, trackSize, transferSignal))
            : candidate.category === 'web' && url
              ? await read(() => source.publicImage(url, trackSize, transferSignal)) : undefined;
          if (!result && candidate.category === 'web') {
            const original = publicImageUrl(url)?.href;
            const full = publicImageUrl(rendition)?.href;
            const displayed = publicImageUrl(preview)?.href;
            if (full && full !== original) {
              result = await read(() => source.publicImage(full, trackSize, transferSignal), 'rendition');
            }
            if (!result && displayed && displayed !== original && displayed !== full) {
              result = await read(() => source.publicImage(displayed, trackSize, transferSignal), 'preview');
            }
          }
          results[index] = result ?? (oversized ? 'oversized' : 'unavailable');
          if (result && ++saved >= archiveEntryLimit) throw new ExportError('size');
          if (!result) warnings.missing++;
          if (!result && oversized) warnings.oversized++;
          if (result?.fallback) warnings[result.fallback]++;
          progress(++done, total);
        }
      } catch (error) {
        controller.abort(error);
        throw error;
      }
    }
    // Wait for both readers to release their stream locks if one fails fatally.
    const workers = await Promise.allSettled([worker(), worker()]);
    const failure = workers.find(result => result.status === 'rejected');
    if (failure) throw controller.signal.reason;
    const paths = new Set<string>();
    const suffixes = new Map<string, number>();
    const counts = { attachments: 0, generated: 0, web: 0 };
    for (const [index, [key, candidate]] of queue.entries()) {
      if (index % 128 === 0) await yieldToBrowser(signal);
      const result = results[index];
      if (result === 'oversized') resolved.set(key, result);
      if (!result || typeof result === 'string') continue;
      const { blob, extension } = result;
      const { category } = candidate;
      const type = extension ? imageTypes[extension] : blob.type && blob.type !== 'application/octet-stream' ? blob.type : undefined;
      const number = String(++counts[category]).padStart(3, '0');
      const path = category === 'attachments' ? attachmentPath(displayName(candidate), number, type, paths, suffixes)
        : 'files/' + category + '/image-' + number + '.' + extension;
      if (!archivePath(path, category) || paths.has(archiveKey(path))) throw new ExportError('file');
      paths.add(archiveKey(path));
      // Preserve the original basename. A conflicting or missing extension
      // can make otherwise recognizable bytes unsuitable for local embedding.
      const inline = extension && (category !== 'attachments' || path.toLowerCase().endsWith('.' + extension) ||
        extension === 'jpg' && path.toLowerCase().endsWith('.jpeg'));
      const file: CollectedFile = { category, path, blob, presentation: inline ? 'image' : 'link',
        ...(type ? { mediaType: type } : {}) };
      files.push(file);
      resolved.set(key, file);
    }
  }

  const enabled = includesFiles(selection);
  function outputParts(candidate: FileCandidate): Part[] {
    const selected = selection[candidate.category];
    const key = selected ? identity(candidate) : undefined;
    const file = key ? resolved.get(key) : undefined;
    const placement = candidate.join ? { join: true as const } : {};
    const name = displayName(candidate);
    const label = candidate.category === 'attachments' ? 'Attachment'
      : candidate.category === 'generated' ? 'Generated image' : 'Web image';
    let output: Part;
    if (file && file !== 'oversized') {
      const { path, category, mediaType, presentation } = file;
      const reference: FileReference = {
        type: 'file', category, path, presentation, name: name ?? (category === 'attachments' ? path.split('/').at(-1) ?? label : 'Image'),
        ...(mediaType ? { mediaType } : {}), ...placement,
      };
      output = reference;
    } else {
      const description = label + (name ? ' “' + name + '”' : '') + (selected
        ? file === 'oversized' ? ' unavailable (exceeds 64 MiB)' : ' unavailable'
        : enabled ? ' omitted (category not selected)' : ' omitted (file export disabled)');
      output = { type: 'marker', reason: selected ? 'unavailable' : 'omitted', description, ...placement };
    }
    const description = [candidate.caption, candidate.provenance].filter(Boolean).join(' · ');
    return description ? [output, { type: 'text', text: ' (' + description + ')', join: true, literal: true }] : [output];
  }

  const output: Conversation = { title: conversation.title, exchanges: [] };
  function convert(message: Message<SourcePart>): Message {
    return { role: message.role, parts: message.parts.flatMap(part => part.type === 'candidate' ? outputParts(part) : [part]) };
  }
  processed = 0;
  for (const { user, assistants } of conversation.exchanges) {
    const answers: Message[] = [];
    if (++processed % 128 === 0) await yieldToBrowser(signal);
    for (const assistant of assistants) {
      if (++processed % 128 === 0) await yieldToBrowser(signal);
      answers.push(convert(assistant));
    }
    output.exchanges.push({ user: user && convert(user), assistants: answers });
  }
  source.check();
  return { conversation: output, files, warnings };
}
