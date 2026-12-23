// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import {
  ExportError, fileLimit, messages, yieldToBrowser,
  type Asset, type Conversation, type Message, type Part, type SourcePart,
} from './model.ts';

const pathPattern = /^images\/image-\d{3,}\.(?:png|jpg|gif|webp|avif|bmp)$/;
export function imagePath(value: string): boolean {
  return pathPattern.test(value);
}

export interface SavedImage { path: string; blob: Blob }
export interface Warnings { unsupported: number; missing: number; placement: number }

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
  conversation: Conversation<SourcePart>, include: boolean, fetchImage: (id: string) => Promise<Blob>,
  check: () => void, signal: AbortSignal, progress: (completed: number, total: number) => void,
): Promise<{ conversation: Conversation; files: SavedImage[]; warnings: Warnings }> {
  const warnings: Warnings = { unsupported: 0, missing: 0, placement: 0 };
  const ids = new Set<string>();
  let unresolvable = 0;
  let processed = 0;
  for (const message of messages(conversation)) {
    if (++processed % 128 === 0) {
      await yieldToBrowser(signal);
      check();
    }
    for (const part of message.parts) {
      if (part.type === 'marker' && part.reason === 'unsupported') warnings.unsupported++;
      if (part.type !== 'asset') continue;
      if (part.boundary) warnings.placement++;
      if (!include) continue;
      if (part.id) ids.add(part.id);
      else unresolvable++;
    }
  }

  const files: SavedImage[] = [];
  const resolved = new Map<string, string>();
  if (include) {
    const queue = [...ids];
    const total = queue.length + unresolvable;
    let completed = unresolvable;
    let next = 0;
    let bytes = 0;
    warnings.missing = unresolvable;
    const results: (Omit<SavedImage, 'path'> & { extension: string })[] = [];
    let stopped = false;
    if (total) progress(completed, total);
    async function collect(): Promise<void> {
      try {
        while (next < queue.length && !stopped) {
          check();
          const index = next++;
          const id = queue[index];
          if (!id) throw new ExportError('image');
          let result: (typeof results)[number] | undefined;
          try {
            const blob = await fetchImage(id);
            const extension = await imageExtension(blob);
            if (extension) result = { blob, extension };
          } catch (error) {
            if (error instanceof ExportError && ['modified', 'changed', 'size'].includes(error.code)) {
              throw error;
            }
            check();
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
    for (const [index, id] of queue.entries()) {
      const result = results[index];
      if (!result) continue;
      const path = 'images/image-' + String(files.length + 1).padStart(3, '0') + '.' + result.extension;
      files.push({ path, blob: result.blob });
      resolved.set(id, path);
    }
  }

  function outputPart(part: Asset): Part {
    if (!include) return { type: 'marker', reason: 'omitted' };
    const path = part.id ? resolved.get(part.id) : undefined;
    return path ? { type: 'image', path } : { type: 'marker', reason: 'unavailable' };
  }

  const output: Conversation = { title: conversation.title, exchanges: [] };
  function convert(message: Message<SourcePart>): Message {
    return { role: message.role, parts: message.parts.map(part => part.type === 'asset' ? outputPart(part) : part) };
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
