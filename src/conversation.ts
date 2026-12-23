// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { checkMessageStatus, fileId, messageRecord } from './acquisition.ts';
import {
  ExportError, messages, object, rangeCount, text, yieldToBrowser,
  type Asset, type Conversation, type Exchange, type Message, type Range, type SourcePart,
} from './model.ts';

const internalTypes = new Set([
  'user_editable_context', 'model_editable_context', 'thoughts', 'reasoning_recap',
  'tether_browsing_display', 'tether_browsing_code', 'execution_output', 'system_error',
]);
const attachmentTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp',
  'image/heic', 'image/heif', 'image/tiff', 'image/svg+xml']);
const unsupportedParts = new Map([
  ['audio_asset_pointer', 'Audio content is not supported'],
  ['audio_transcription', 'Audio content is not supported'],
  ['video_asset_pointer', 'Video content is not supported'],
  ['real_time_user_audio_video_asset_pointer', 'Audio or video content is not supported'],
]);

function equivalence(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => equivalence(item, right[index]));
  }
  const a = object(left);
  const b = object(right);
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && equivalence(a[key], b[key]));
}

function asset(value: unknown): Asset {
  const pointer = typeof value === 'string' ? /^(?:sediment|file-service):\/\/(.+)$/.exec(value)?.[1] : undefined;
  return fileId(pointer) ? { type: 'asset', id: pointer } : { type: 'asset' };
}

function generatedImage(value: unknown): boolean {
  const part = object(value);
  const meta = object(part?.metadata);
  return part?.content_type === 'image_asset_pointer' && Boolean(
    text(object(meta?.generation)?.gen_id) ?? text(object(meta?.dalle)?.gen_id),
  );
}

function eligible(message: Record<string, unknown>): Message<SourcePart> | undefined {
  const role = object(message.author)?.role;
  if (role === 'system' || role === 'developer' || role === 'function') return;
  if (role !== 'user' && role !== 'assistant' && role !== 'tool') throw new ExportError('schema');

  const metadata = object(message.metadata);
  if (message.metadata != null && !metadata) throw new ExportError('schema');
  if (metadata?.is_visually_hidden_from_conversation || metadata?.is_user_system_message ||
      metadata?.is_redacted || metadata?.is_thinking_preamble_message) return;
  if (message.recipient != null && typeof message.recipient !== 'string') throw new ExportError('schema');
  if (message.recipient && message.recipient !== 'all') return;
  if (message.channel != null && typeof message.channel !== 'string') throw new ExportError('schema');
  if (role !== 'user' && message.channel && message.channel !== 'final') return;

  const content = object(message.content);
  const type = text(content?.content_type);
  if (role === 'tool') {
    // Only project the visible generated-image result, never tool text or metadata.
    if (type !== 'multimodal_text' || !Array.isArray(content?.parts)) return;
    const parts = content.parts.filter(generatedImage).map(part => asset(object(part)?.asset_pointer));
    if (parts.length) return { role: 'assistant', parts };
    return;
  }
  if (type && internalTypes.has(type)) return;
  if (!content || !type) throw new ExportError('schema');
  const parts: SourcePart[] = [];
  if (type === 'image_asset_pointer') {
    parts.push(asset(content.asset_pointer));
  } else if (type === 'text' || type === 'multimodal_text') {
    if (!Array.isArray(content.parts)) throw new ExportError('schema');
    for (const raw of content.parts) {
      if (typeof raw === 'string') {
        parts.push({ type: 'text', text: raw });
        continue;
      }
      const part = object(raw);
      if (!part || !text(part.content_type)) throw new ExportError('schema');
      if (part.content_type === 'image_asset_pointer') {
        parts.push(asset(part.asset_pointer));
      } else if (part.content_type === 'text') {
        if (typeof part.text !== 'string') throw new ExportError('schema');
        parts.push({ type: 'text', text: part.text });
      } else {
        if (internalTypes.has(String(part.content_type))) continue;
        if (typeof part.text === 'string') parts.push({ type: 'text', text: part.text });
        parts.push({
          type: 'marker', reason: 'unsupported',
          description: unsupportedParts.get(String(part.content_type)) ?? 'Unsupported message content',
        });
      }
    }
  } else {
    const description = unsupportedParts.get(type);
    if (!description) throw new ExportError('schema');
    if (typeof content.text === 'string') parts.push({ type: 'text', text: content.text });
    parts.push({ type: 'marker', reason: 'unsupported', description });
  }

  if (role === 'user' && metadata?.attachments != null) {
    if (!Array.isArray(metadata.attachments)) throw new ExportError('schema');
    const present = new Set(parts.flatMap(part => part.type === 'asset' && part.id ? [part.id] : []));
    for (const item of metadata.attachments) {
      const attachment = object(item);
      if (!attachment) throw new ExportError('schema');
      if (typeof attachment.mime_type !== 'string' || !attachmentTypes.has(attachment.mime_type.toLowerCase())) continue;
      const id = attachment.id;
      if (fileId(id)) {
        if (present.has(id)) continue;
        present.add(id);
        parts.push({ type: 'asset', id, boundary: true });
      } else if (!parts.some(part => part.type === 'asset' && !part.id)) {
        parts.push({ type: 'asset', boundary: true });
      }
    }
  }
  return parts.some(part => part.type !== 'text' || part.text.trim()) ? { role, parts } : undefined;
}

export async function normalize(
  history: { title: string; chunks: unknown[][] }, signal: AbortSignal,
): Promise<Conversation<SourcePart>> {
  signal.throwIfAborted();
  const exchanges: Exchange<SourcePart>[] = [];
  const seen = new Map<string, Record<string, unknown>>();
  let current: Exchange<SourcePart> | undefined;
  let processed = 0;
  for (const chunk of history.chunks) {
    for (const raw of chunk) {
      if (++processed % 128 === 0) await yieldToBrowser(signal);
      const { message, id } = messageRecord(raw);
      checkMessageStatus(message);
      if (id) {
        const previous = seen.get(id);
        if (previous) {
          if (!equivalence(previous, message)) throw new ExportError('history');
          continue;
        }
        seen.set(id, message);
      }
      const normalized = eligible(message);
      if (!normalized) continue;
      if (normalized.role === 'user') {
        current = { user: normalized, assistants: [] };
        exchanges.push(current);
      } else {
        if (!current) {
          current = { user: null, assistants: [] };
          exchanges.push(current);
        }
        current.assistants.push(normalized);
      }
    }
  }
  return { title: history.title, exchanges };
}

export function select(conversation: Conversation<SourcePart>, range: Range): Conversation<SourcePart> {
  const count = rangeCount(range);
  const prelude = conversation.exchanges[0]?.user === null ? 1 : 0;
  const exchanges = count === undefined ? conversation.exchanges : conversation.exchanges.slice(
    Math.max(prelude, conversation.exchanges.length - count),
  );
  if (!exchanges.length) throw new ExportError('empty');
  return { title: conversation.title, exchanges };
}

export function countMessages(conversation: Conversation<unknown>): number {
  let count = 0;
  for (const _ of messages(conversation)) count++;
  return count;
}
