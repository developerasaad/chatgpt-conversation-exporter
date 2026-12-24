// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import {
  ExportError, fileLimit, includesImages, messages, yieldToBrowser,
  type Asset, type Conversation, type ImageSelection, type Message, type Part, type SourcePart,
} from '../shared/model.ts';

const pathPattern = /^images\/image-\d{3,}\.(?:png|jpg|gif|webp|avif|bmp)$/;
export function imagePath(value: string): boolean {
  return pathPattern.test(value);
}

export interface SavedImage { path: string; blob: Blob }
export interface Warnings { unsupported: number; missing: number; placement: number; preview: number }

async function imageExtension(blob: Blob): Promise<string | undefined> {
  const data = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const ascii = (offset: number, length: number) =>
    String.fromCharCode(...data.subarray(offset, offset + length));
  const generic = blob.type === 'application/octet-stream';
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

export async function collectImages(
  conversation: Conversation<SourcePart>, selection: ImageSelection, fetchImage: (id: string) => Promise<Blob>,
  fetchPublic: (url: string) => Promise<Blob>,
  check: () => void, signal: AbortSignal, progress: (completed: number, total: number) => void,
): Promise<{ conversation: Conversation; files: SavedImage[]; warnings: Warnings }> {
  const warnings: Warnings = { unsupported: 0, missing: 0, placement: 0, preview: 0 };
  const candidates = new Map<string, Asset>();
  function identity(part: Asset): string | undefined {
    return part.id ? 'file:' + part.id : part.url ?? part.rendition ?? part.preview;
  }
  let unresolvable = 0;
  let processed = 0;
  for (const message of messages(conversation)) {
    if (++processed % 128 === 0) {
      await yieldToBrowser(signal);
      check();
    }
    for (const part of message.parts) {
      if (part.type === 'marker' && part.reason === 'unsupported') warnings.unsupported++;
      if (part.type !== 'asset' || !selection[part.category]) continue;
      if (part.boundary) warnings.placement++;
      const key = identity(part);
      if (key) {
        const first = candidates.get(key);
        if (!first) candidates.set(key, part);
        else {
          const preview = first.preview ?? part.preview;
          const rendition = first.rendition ?? part.rendition;
          if (preview !== first.preview || rendition !== first.rendition) candidates.set(key, {
            ...first, ...(preview ? { preview } : {}), ...(rendition ? { rendition } : {}),
          });
        }
      } else unresolvable++;
    }
  }

  const files: SavedImage[] = [];
  const resolved = new Map<string, string>();
  if (candidates.size || unresolvable) {
    const queue = [...candidates];
    const total = queue.length + unresolvable;
    let completed = unresolvable;
    let next = 0;
    let bytes = 0;
    warnings.missing = unresolvable;
    const results: (Omit<SavedImage, 'path'> & { extension: string; preview: boolean })[] = [];
    let stopped = false;
    progress(completed, total);
    async function collect(): Promise<void> {
      try {
        while (next < queue.length && !stopped) {
          check();
          const index = next++;
          const asset = queue[index]?.[1];
          if (!asset) throw new ExportError('image');
          async function read(fetch: () => Promise<Blob>, preview: boolean) {
            try {
              const blob = await fetch();
              const extension = await imageExtension(blob);
              if (extension) return { blob, extension, preview };
            } catch (error) {
              if (error instanceof ExportError && ['modified', 'changed', 'size'].includes(error.code)) throw error;
              check();
            }
            return undefined;
          }
          const { id, url } = asset;
          let result = id ? await read(() => fetchImage(id), false)
            : url ? await read(() => fetchPublic(url), false) : undefined;
          const { rendition, preview } = asset;
          if (!result && rendition && rendition !== url) result = await read(() => fetchPublic(rendition), true);
          if (!result && preview && preview !== url && preview !== rendition) {
            result = await read(() => fetchPublic(preview), true);
          }
          check();
          if (result) {
            bytes += result.blob.size;
            if (bytes > fileLimit) throw new ExportError('size');
            results[index] = result;
          } else {
            warnings.missing++;
          }
          progress(++completed, total);
        }
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
    await Promise.all([collect(), collect()]);
    for (const [index, [id]] of queue.entries()) {
      const result = results[index];
      if (!result) continue;
      if (result.preview) warnings.preview++;
      const path = 'images/image-' + String(files.length + 1).padStart(3, '0') + '.' + result.extension;
      files.push({ path, blob: result.blob });
      resolved.set(id, path);
    }
  }

  const omitted = includesImages(selection) ? { description: 'Image omitted — image category not selected' } : {};
  function outputParts(part: Asset): Part[] {
    const selected = selection[part.category];
    const key = selected ? identity(part) : undefined;
    const path = key ? resolved.get(key) : undefined;
    const placement = part.join ? { join: true as const } : {};
    const image: Part = path ? { type: 'image', path, ...placement }
      : selected ? { type: 'marker', reason: 'unavailable', ...placement }
      : { type: 'marker', reason: 'omitted', ...omitted, ...placement };
    const description = [part.caption, part.provenance].filter(Boolean).join(' · ');
    return description ? [image, { type: 'text', text: ' (' + description + ')', join: true, literal: true }] : [image];
  }

  const output: Conversation = { title: conversation.title, exchanges: [] };
  function convert(message: Message<SourcePart>): Message {
    return { role: message.role, parts: message.parts.flatMap(part => part.type === 'asset' ? outputParts(part) : [part]) };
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
  check();
  return { conversation: output, files, warnings };
}
