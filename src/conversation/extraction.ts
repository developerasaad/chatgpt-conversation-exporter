// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { markdownSource, type SourceSpan } from '../export/formats.ts';
import { checkMessageStatus, fileId, mediaType, messageRecord, publicImageUrl, sandboxPath } from './acquisition.ts';
import {
  ExportError, messages, object, rangeCount, text, whole, yieldToBrowser,
  type FileCandidate, type Conversation, type Exchange, type Message, type Range, type SourcePart,
} from '../shared/model.ts';

const internalTypes = new Set([
  'user_editable_context', 'model_editable_context', 'thoughts', 'reasoning_recap',
  'tether_browsing_display', 'tether_browsing_code', 'execution_output', 'system_error',
]);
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

function nativeId(value: unknown): string | undefined {
  const id = typeof value === 'string' ? /^(?:sediment|file-service):\/\/(.+)$/.exec(value)?.[1] : undefined;
  return fileId(id) ? id : undefined;
}

function nativeCandidate(value: unknown, category: 'attachments' | 'created', kind: FileCandidate['kind']): FileCandidate {
  const id = nativeId(value);
  return {
    type: 'candidate', category, kind,
    ...(id ? { locator: { kind: 'native', id } } : {}),
  };
}

function nativeCandidateId(part: FileCandidate): string | undefined {
  return part.locator?.kind === 'native' ? part.locator.id : undefined;
}

function attachmentDetails(value: Record<string, unknown>, size: unknown): Pick<FileCandidate, 'name' | 'mediaType' | 'size'> {
  const name = text(value.name);
  const type = mediaType(value.mime_type);
  return { ...(name ? { name } : {}), ...(type ? { mediaType: type } : {}), ...(whole(size) ? { size } : {}) };
}

function attachmentPointer(value: Record<string, unknown>): FileCandidate {
  return { ...nativeCandidate(value.asset_pointer, 'attachments', 'download'), ...attachmentDetails(value, value.size_bytes) };
}

function createdPointer(value: Record<string, unknown>, attachments: unknown): FileCandidate | undefined {
  // A visible file pointer identifies an occurrence. A native ID alone does
  // not establish that it is a created output or the intended revision.
  const id = nativeId(value.asset_pointer);
  if (id && Array.isArray(attachments) && attachments.some(attachment => object(attachment)?.id === id)) return;
  return { type: 'candidate', category: 'created', kind: 'download', ...attachmentDetails(value, value.size_bytes) };
}

function addAttachments(parts: SourcePart[], value: unknown): void {
  if (!Array.isArray(value)) throw new ExportError('schema');
  const inline = new Map<string, FileCandidate[]>();
  for (const part of parts) {
    if (part.type !== 'candidate' || part.category !== 'attachments') continue;
    const id = nativeCandidateId(part);
    if (!id) continue;
    const occurrences = inline.get(id);
    if (occurrences) occurrences.push(part);
    else inline.set(id, [part]);
  }
  const associated = new Set<string>();
  for (const raw of value) {
    const occurrence = object(raw);
    if (!occurrence) throw new ExportError('schema');
    const id = fileId(occurrence.id) ? occurrence.id : undefined;
    const details = attachmentDetails(occurrence, occurrence.size);
    if (id) {
      const pointers = inline.get(id);
      if (pointers) {
        if (!associated.has(id)) {
          for (const pointer of pointers) Object.assign(pointer, details);
          associated.add(id);
        }
        continue;
      }
    }
    parts.push({
      type: 'candidate', category: 'attachments', kind: 'download',
      ...(id ? { locator: { kind: 'native', id } } : {}), ...details,
    });
  }
}

function generationId(value: Record<string, unknown>): string | undefined {
  const metadata = object(value.metadata);
  return text(object(metadata?.generation)?.gen_id) ?? text(object(metadata?.dalle)?.gen_id);
}

function imageResult(
  message: Record<string, unknown>, metadata: Record<string, unknown> | undefined,
  content: Record<string, unknown> | undefined, previous?: Record<string, unknown>,
): { parts: FileCandidate[]; needsFinal: boolean; shadowTool?: string } {
  const channel = message.channel;
  if (message.recipient !== 'all' || (channel != null && channel !== 'commentary' && channel !== 'final') ||
      (message.status != null && message.status !== 'finished_successfully') ||
      metadata?.is_complete === false || metadata?.is_error ||
      object(metadata?.finish_details)?.type === 'interrupted' || !content) {
    return { parts: [], needsFinal: false };
  }
  const rawParts = content.content_type === 'multimodal_text' && Array.isArray(content.parts)
    ? content.parts : [content];
  const tagged = message.status === 'finished_successfully' &&
    Boolean(text(metadata?.image_gen_title) ?? text(metadata?.image_gen_task_id));
  const author = object(message.author);
  const toolName = text(author?.name);
  const pairedCall = channel === 'commentary' && toolName !== undefined && previous?.recipient === toolName &&
    previous.channel === 'commentary' && object(previous.author)?.role === 'assistant' &&
    object(previous.content)?.content_type === 'code';

  // Newer saved results can omit the generation metadata. Accept the final
  // image-only tool record, or a paired commentary result once its turn settles.
  const imageOnly = author?.role === 'tool' && toolName !== undefined && rawParts.length > 0 &&
    rawParts.every(raw => {
      const part = object(raw);
      return part?.content_type === 'image_asset_pointer' && whole(part.width) && part.width > 0 &&
        whole(part.height) && part.height > 0 && Boolean(text(part.asset_pointer));
    });
  const shaped = imageOnly && (channel === 'final' || pairedCall);
  const parts = rawParts.flatMap(raw => {
    const part = object(raw);
    return part?.content_type === 'image_asset_pointer' && (shaped || (tagged && generationId(part)))
      ? [nativeCandidate(part.asset_pointer, 'created', 'image')] : [];
  });
  return {
    parts, needsFinal: !tagged && pairedCall && message.status !== 'finished_successfully',
    ...(!tagged && shaped && channel === 'final' && toolName ? { shadowTool: toolName } : {}),
  };
}

function provenance(value: unknown): string | undefined {
  const url = publicImageUrl(value);
  if (!url || /(?:^|\.)oaiusercontent\.com$/i.test(url.hostname) ||
      (url.hostname === 'chatgpt.com' && url.pathname.startsWith('/backend-api/'))) return;
  url.search = '';
  return url.href;
}

function webCandidate(source: unknown, caption: unknown, page: unknown, displayedPreview?: unknown, displayedContent?: unknown): FileCandidate {
  const id = nativeId(source);
  const url = publicImageUrl(source)?.href;
  const preview = publicImageUrl(displayedPreview)?.href;
  const rendition = publicImageUrl(displayedContent)?.href;
  const label = text(caption);
  const link = provenance(page) ?? provenance(source);
  return {
    type: 'candidate', category: 'web', kind: 'image',
    ...(id ? { locator: { kind: 'native', id } } : url ? { locator: { kind: 'web', url } } : {}),
    ...(preview ? { preview } : {}),
    ...(rendition && rendition !== url ? { rendition } : {}),
    ...(label ? { caption: label } : {}), ...(link ? { provenance: link } : {}),
  };
}

interface TextEdit extends SourceSpan { replacement: SourcePart[] }
type SandboxLink = ReturnType<typeof markdownSource>['sandboxLinks'][number];
interface MarkdownInput {
  source: string;
  parsed: ReturnType<typeof markdownSource>;
}

function referenceAnchor(reference: Record<string, unknown>, source: string): SourceSpan | undefined {
  const marker = text(reference.matched_text);
  const { start_idx: start, end_idx: end } = reference;
  if (whole(start) && whole(end) && start < end && end <= source.length) {
    const candidate = source.slice(start, end);
    if (candidate === marker || (!marker && /^\uE200[^\r\n]+\uE201$/u.test(candidate))) return { start, end };
  }
  if (marker && /^\uE200[^\r\n]+\uE201$/u.test(marker)) {
    const index = source.indexOf(marker);
    if (index >= 0 && source.indexOf(marker, index + marker.length) < 0) {
      return { start: index, end: index + marker.length };
    }
  }
  return undefined;
}

function createdLinkReferences(
  inputs: (MarkdownInput | undefined)[], refs: unknown[], originalText: string[],
  attachments: unknown, uploadedIds: ReadonlySet<string>,
): Map<SandboxLink, { id: string; name: string } | null> {
  const visible = inputs.flatMap(input => input
    ? input.parsed.sandboxLinks.map(link => ({ source: input.source, link })) : []);
  const claims = new Map<SandboxLink, { id: string; name: string } | null>();
  if (!visible.length) return claims;
  const references = refs.flatMap(raw => {
    const ref = object(raw);
    const name = text(ref?.name);
    const marker = text(ref?.matched_text);
    return ref && fileId(ref.id) && name && marker && !uploadedIds.has(ref.id) &&
      !(Array.isArray(attachments) && attachments.some(attachment => object(attachment)?.id === ref.id)) &&
      typeof ref.library_file_id === 'string' && /^libfile[_-][a-z0-9_-]{8,128}$/i.test(ref.library_file_id)
      ? [{ ref, id: ref.id, name, marker }] : [];
  });
  if (!references.length) return claims;
  const original = originalText.filter(source => /sandbox:/i.test(source)).flatMap(source =>
    markdownSource(source).sandboxLinks.map(link => ({ source, link })));
  for (const { ref, id, name, marker } of references) {
    function anchored({ source, link }: { source: string; link: SandboxLink }): boolean {
      const span = referenceAnchor(ref, source);
      return !!span && (span.start >= link.start && span.end <= link.end ||
        span.start <= link.start && span.end >= link.end);
    }

    // A DIL fallback can move a link. Verify its original anchor first, then
    // carry the reference across to the identical destination in the fallback.
    const rawMatches = original.filter(anchored);
    if (rawMatches.length > 1) continue;
    const rawTarget = rawMatches[0]?.link.url;
    if (!rawTarget && originalText.some(source => referenceAnchor(ref, source))) continue;
    const candidates = rawTarget ? visible.filter(({ link }) => link.url === rawTarget) : visible;
    const placed = candidates.filter(anchored);
    let matched = placed;
    if (!matched.length) {
      if (rawTarget) matched = candidates;
      else if (!inputs.some(input => input && referenceAnchor(ref, input.source))) {
        // The server's matched text can identify a unique visible anchor.
        // The file's name is for display and does not identify a link.
        matched = candidates.filter(({ source, link }) => source.slice(link.start, link.end) === marker ||
          (link.label !== undefined && (link.label === marker || '[' + link.label + ']' === marker)));
      }
    }
    const match = matched[0];
    if (!match || matched.length !== 1) continue;
    const { link } = match;
    const previous = claims.get(link);
    if (previous === undefined) claims.set(link, { id, name });
    else if (previous?.id !== id) claims.set(link, null);
  }
  return claims;
}

function referencedImages(reference: Record<string, unknown>): FileCandidate[] | undefined {
  if (reference.type === 'image_inline') {
    const links = reference.asset_pointer_links;
    const pointer = Array.isArray(links) && links.length === 1 ? text(links[0]) : undefined;
    const parsed = pointer ? URL.parse(pointer) : null;
    const locator = parsed?.protocol === 'browse:' && parsed.searchParams.getAll('url').length === 1
      ? parsed.searchParams.get('url') : pointer;
    return [webCandidate(locator, text(reference.alt) ?? reference.clicked_from_title, reference.clicked_from_url)];
  }
  if (reference.type !== 'image_group' && reference.type !== 'image_v2') return;
  if (!Array.isArray(reference.images) || !reference.images.length) return [];
  return reference.images.map(item => {
    const entry = object(item);
    const image = reference.type === 'image_group' ? object(entry?.image_result) : object(entry?.image_result) ?? entry;
    const original = text(image?.original_content_url) ?? text(image?.original_url);
    return webCandidate(original ?? image?.content_url, text(image?.alt) ?? image?.title,
      text(image?.source_url) ?? text(image?.page_url) ?? image?.url, image?.thumbnail_url, image?.content_url);
  });
}

function widgetImages(dil: Record<string, unknown> | undefined): Map<string, FileCandidate[] | null> {
  const results = object(object(object(dil?.appData)?.opGenui)?.componentResults);
  const byQuery = new Map<string, FileCandidate[] | null>();
  for (const raw of Object.values(results ?? {})) {
    const widget = object(raw);
    const state = object(widget?.state);
    if (widget?.componentName !== 'AsyncImage' || widget.status !== 'resolved' ||
        state?.is_loading !== false || !Array.isArray(state.images)) continue;
    const images = new Map<string, FileCandidate[]>();
    for (const item of state.images) {
      const image = object(item);
      const query = text(image?.image_search_query);
      if (!query) continue;
      const group = images.get(query) ?? [];
      group.push(webCandidate(text(image?.original_content_url) ?? image?.content_url,
        image?.title, image?.url, image?.thumbnail_url, image?.content_url));
      images.set(query, group);
    }
    for (const [query, group] of images) byQuery.set(query, byQuery.has(query) ? null : group);
  }
  return byQuery;
}

function visibleText(
  parts: SourcePart[], metadata: Record<string, unknown> | undefined, messageId: string | undefined, originalText: string[],
  uploadedIds: ReadonlySet<string>,
): SourcePart[] {
  const dil = object(metadata?.model_dil_v2);
  const widgets = widgetImages(dil);
  const refs = Array.isArray(metadata?.content_references) ? metadata.content_references : [];
  if (!refs.length && !widgets.size &&
      !parts.some(part => part.type === 'text' && /!\[|\{@body|sandbox:/i.test(part.text))) return parts;
  const inputs = parts.map(part => part.type === 'text'
    ? { source: part.text, parsed: markdownSource(part.text), edits: [] as TextEdit[] } : undefined);
  const created = createdLinkReferences(inputs, refs, originalText, metadata?.attachments, uploadedIds);
  for (const input of inputs) {
    if (!input) continue;
    for (const link of input.parsed.sandboxLinks) {
      const { start, end, url, label, caption } = link;
      const native = created.get(link);
      const path = sandboxPath(url);
      const name = native?.name ?? path?.split('/').at(-1);
      const locator = native ? { kind: 'native' as const, id: native.id }
        : path && messageId ? { kind: 'sandbox' as const, messageId, path } : undefined;
      input.edits.push({ start, end, replacement: [{
        type: 'candidate', category: 'created', kind: 'download',
        ...(locator ? { locator } : {}),
        ...(name ? { name } : {}), ...(label ? { label } : {}), ...(caption ? { caption } : {}),
      }] });
    }
    for (const span of input.parsed.sandboxDefinitions) input.edits.push({ ...span, replacement: [] });
    for (const { start, end, url, caption } of input.parsed.images) {
      input.edits.push({ start, end, replacement: [webCandidate(url, caption, undefined)] });
    }
    for (const { start, end, sharedUrl } of input.parsed.imageDefinitions) {
      if (!sharedUrl) {
        input.edits.push({ start, end, replacement: [] });
        continue;
      }
      const parsed = URL.parse(sharedUrl);
      const signed = parsed && (parsed.pathname === '/backend-api/estuary/content' ||
        [...parsed.searchParams.keys()].some(key => /^(?:sig|signature|token|x-amz-|x-goog-)/i.test(key)));
      if (signed) {
        const label = /^[^\r\n]*?\]:[ \t]*/.exec(input.source.slice(start, end))?.[0];
        const clean = provenance(sharedUrl);
        input.edits.push({ start, end, replacement: label && clean
          ? [{ type: 'text', text: label + '<' + clean + '>\n' }] : [] });
      }
    }
    const literal = (start: number, end: number) => input.parsed.code.some(span => start < span.end && end > span.start);
    const body = /^[ \t]*\{@body const \[\w+,\s*\w+\]\s*=\s*DIL\.useState\([^\r\n]*\)\}[ \t]*(?:\r?\n|$)/gm;
    const directives = [...input.source.matchAll(body)].filter(match => !literal(match.index, match.index + match[0].length));
    // Static labels in a recognized DIL card survive as source text. Dynamic
    // expressions and unrecognized syntax are preserved without evaluating them.
    const firstDirective = directives[0];
    if (firstDirective) {
      const tags = /<\/?(?:card|row|box|column|grid|grid-item|title|caption|text|badge|label)(?:\s+[a-z][\w-]*=(?:"[^"\r\n]*"|\{\d+\}|\d+))*\s*>|<(?:spacer|divider|icon)(?:\s+[a-z][\w-]*="[^"\r\n]*")*\s*\/>/gi;
      let depth = 0;
      const cardEdits: TextEdit[] = [];
      for (const match of input.source.matchAll(tags)) {
        const end = match.index + match[0].length;
        if (literal(match.index, end) || match.index < firstDirective.index) continue;
        if (/^<card[ >]/i.test(match[0])) depth++;
        if (!depth) continue;
        cardEdits.push({ start: match.index, end, replacement: [] });
        if (/^<\/card\s*>/i.test(match[0]) && --depth === 0) {
          input.edits.push(...cardEdits);
          cardEdits.length = 0;
        }
      }
      const firstCard = input.edits.find(edit => input.source.startsWith('<card', edit.start));
      if (firstCard) for (const match of directives) {
        if (match.index < firstCard.start) input.edits.push({ start: match.index, end: match.index + match[0].length, replacement: [] });
      }
    }
  }

  const boundary: FileCandidate[] = [];
  const handled = new Set<string>();
  for (const raw of refs) {
    const reference = object(raw);
    if (!reference) continue;
    const assets = referencedImages(reference);
    const alt = reference.type === 'alt_text' || reference.type === 'client_defined_widget'
      ? text(reference.alt) : undefined;
    if (!assets && !alt) continue;
    const candidates = inputs.flatMap(input => {
      if (!input) return [];
      const span = referenceAnchor(reference, input.source);
      return span ? [{ input, span }] : [];
    });
    const candidate = candidates.length === 1 ? candidates[0] : undefined;
    const referenceKey = JSON.stringify([reference.type, reference.matched_text, reference.start_idx, reference.end_idx, assets, alt]);
    if (handled.has(referenceKey)) continue;
    handled.add(referenceKey);
    if (!candidate) {
      if (assets?.length) boundary.push(...assets
        .map(asset => ({ ...asset, boundary: true as const })));
      continue;
    }
    const { input, span } = candidate;
    if (input.parsed.code.some(code => span.start < code.end && span.end > code.start)) continue;
    const overlapping = input.edits.filter(edit => span.start < edit.end && span.end > edit.start);
    if (overlapping.length) {
      const locator = assets?.length === 1 ? assets[0]?.locator : undefined;
      const duplicate = locator && overlapping.some(edit => edit.start === span.start && edit.end === span.end &&
        edit.replacement.some(part => part.type === 'candidate' &&
          (locator.kind === 'web' && part.locator?.kind === 'web' && locator.url === part.locator.url ||
            locator.kind === 'native' && part.locator?.kind === 'native' && locator.id === part.locator.id)));
      if (assets && !duplicate) {
        boundary.push(...assets.map(asset => ({ ...asset, boundary: true as const })));
      }
      continue;
    }
    const placeholder = /^\uE200[^\r\n]+\uE201$/u.test(input.source.slice(span.start, span.end));
    if (!placeholder) {
      if (assets?.length) boundary.push(...assets
        .map(asset => ({ ...asset, boundary: true as const })));
      continue;
    }
    const replacement: SourcePart[] = [];
    const displayed = assets && !assets.length ? [webCandidate(undefined, undefined, undefined)] : assets;
    for (const asset of displayed ?? []) {
      if (replacement.length) replacement.push({ type: 'text', text: ' ' });
      replacement.push(asset);
    }
    if (alt) {
      replacement.push({ type: 'text', text: alt, literal: true });
    }
    if (replacement.length) input.edits.push({ ...span, replacement });
  }

  for (const input of inputs) {
    if (!input || !widgets.size) continue;
    for (const match of input.source.matchAll(/\uE200image_group\uE202([^\uE201]{1,4096})\uE201/gu)) {
      const start = match.index;
      const end = start + match[0].length;
      if ([...input.parsed.code, ...input.edits].some(span => start < span.end && end > span.start)) continue;
      let queries: unknown;
      try {
        queries = object(JSON.parse(match[1] ?? ''))?.query;
      } catch {
        continue;
      }
      if (!Array.isArray(queries) || !queries.length || !queries.some(query => typeof query === 'string' && widgets.has(query))) continue;
      const replacement: SourcePart[] = [];
      for (const query of queries) {
        const assets = typeof query === 'string' ? widgets.get(query) : undefined;
        for (const asset of assets ?? [webCandidate(undefined, undefined, undefined)]) {
          if (replacement.length) replacement.push({ type: 'text', text: ' ' });
          replacement.push(asset);
        }
      }
      input.edits.push({ start, end, replacement });
    }
  }

  const output = parts.flatMap((part, index) => {
    const input = inputs[index];
    if (!input?.edits.length) return [part];
    const pieces: SourcePart[] = [];
    let cursor = 0;
    function append(piece: SourcePart) {
      pieces.push(pieces.length ? { ...piece, join: true } : piece);
    }
    for (const edit of input.edits.sort((left, right) => left.start - right.start)) {
      if (edit.start < cursor) continue;
      if (edit.start > cursor) append({ type: 'text', text: input.source.slice(cursor, edit.start) });
      for (const value of edit.replacement) append(value);
      cursor = edit.end;
    }
    if (cursor < input.source.length) append({ type: 'text', text: input.source.slice(cursor) });
    return pieces;
  });
  return [...output, ...boundary];
}

function eligible(
  message: Record<string, unknown>, previous: Record<string, unknown> | undefined,
  needsFinal: Set<Message<SourcePart>>, shadows: Map<Message<SourcePart>, string>, uploadedIds: ReadonlySet<string>,
): Message<SourcePart> | undefined {
  const role = object(message.author)?.role;
  if (role === 'system' || role === 'developer' || role === 'function') return;
  if (role !== 'user' && role !== 'assistant' && role !== 'tool') throw new ExportError('schema');

  const metadata = object(message.metadata);
  if (message.metadata != null && !metadata) throw new ExportError('schema');
  if (metadata?.is_visually_hidden_from_conversation || metadata?.is_user_system_message ||
      metadata?.is_redacted || metadata?.is_thinking_preamble_message) return;
  if (message.recipient != null && typeof message.recipient !== 'string') throw new ExportError('schema');
  if (message.channel != null && typeof message.channel !== 'string') throw new ExportError('schema');
  const content = object(message.content);
  const type = text(content?.content_type);
  const ordinarilyVisible = (!message.recipient || message.recipient === 'all') &&
    (role === 'user' || !message.channel || message.channel === 'final');
  if (role === 'tool' || !ordinarilyVisible) {
    if (role === 'user') return;
    const { parts, needsFinal: tentative, shadowTool } = imageResult(message, metadata, content, previous);
    if (!parts.length) return;
    const answer: Message<SourcePart> = { role: 'assistant', parts };
    if (tentative) needsFinal.add(answer);
    if (shadowTool) shadows.set(answer, shadowTool);
    return answer;
  }
  if (type && internalTypes.has(type)) return;
  if (!content || !type) throw new ExportError('schema');
  const parts: SourcePart[] = [];
  let originalText: string[] = [];
  if (role === 'user' && (type === 'image_asset_pointer' || type === 'file_asset_pointer')) {
    parts.push(attachmentPointer(content));
  } else if (type === 'image_asset_pointer') {
    parts.push(nativeCandidate(content.asset_pointer, 'created', 'image'));
  } else if (type === 'file_asset_pointer') {
    const file = createdPointer(content, metadata?.attachments);
    if (file) parts.push(file);
  } else if (type === 'text' || type === 'multimodal_text') {
    if (!Array.isArray(content.parts)) throw new ExportError('schema');
    const dil = role === 'assistant' ? object(metadata?.model_dil_v2) : undefined;
    const fallback = type === 'text' && object(dil?.appData) ? text(dil?.fallbackMarkdown) : undefined;
    let sourceParts = content.parts;
    if (fallback?.trim() && content.parts.every(part => typeof part === 'string')) {
      originalText = content.parts;
      sourceParts = [fallback];
    }
    for (const raw of sourceParts) {
      if (typeof raw === 'string') {
        parts.push({ type: 'text', text: raw });
        continue;
      }
      const part = object(raw);
      const partType = text(part?.content_type);
      if (!part || !partType) throw new ExportError('schema');
      if (role === 'user' && (partType === 'image_asset_pointer' || partType === 'file_asset_pointer')) {
        parts.push(attachmentPointer(part));
      } else if (partType === 'image_asset_pointer') {
        parts.push(nativeCandidate(part.asset_pointer, 'created', 'image'));
      } else if (partType === 'file_asset_pointer') {
        const file = createdPointer(part, metadata?.attachments);
        if (file) parts.push(file);
      } else if (partType === 'text') {
        if (typeof part.text !== 'string') throw new ExportError('schema');
        parts.push({ type: 'text', text: part.text });
      } else {
        if (internalTypes.has(partType)) continue;
        const description = unsupportedParts.get(partType);
        if (!description) throw new ExportError('schema');
        if (typeof part.text === 'string') parts.push({ type: 'text', text: part.text });
        parts.push({ type: 'marker', reason: 'unsupported', description });
      }
    }
  } else {
    const description = unsupportedParts.get(type);
    if (!description) throw new ExportError('schema');
    if (typeof content.text === 'string') parts.push({ type: 'text', text: content.text });
    parts.push({ type: 'marker', reason: 'unsupported', description });
  }

  if (role === 'user' && metadata?.attachments != null) addAttachments(parts, metadata.attachments);
  const visible = role === 'assistant' ? visibleText(parts, metadata, text(message.id), originalText, uploadedIds) : parts;
  return visible.some(part => part.type !== 'text' || part.text.trim()) ? { role, parts: visible } : undefined;
}

export async function normalize(
  history: { title: string; chunks: unknown[][] }, signal: AbortSignal,
): Promise<Conversation<SourcePart>> {
  signal.throwIfAborted();
  const exchanges: Exchange<SourcePart>[] = [];
  const seen = new Map<string, Record<string, unknown>>();
  let current: Exchange<SourcePart> | undefined;
  const projections = new Set<Message<SourcePart>>();
  const needsFinal = new Set<Message<SourcePart>>();
  const shadows = new Map<Message<SourcePart>, string>();
  const shadowFiles = new Map<string, Set<string>>();
  let previous: Record<string, unknown> | undefined;
  const visibleIds = new Set<string>();
  const uploadedIds = new Set<string>();
  function finishExchange() {
    if (current) {
      const projectedIds = new Set<string>();
      let settled = false;
      for (let index = current.assistants.length - 1; index >= 0; index--) {
        const assistant = current.assistants[index];
        if (!assistant) continue;
        if (!projections.has(assistant)) settled = true;
        if (settled) needsFinal.delete(assistant);
      }
      current.assistants = current.assistants.filter(message => {
        if (needsFinal.has(message)) return false;
        const shadowTool = shadows.get(message);
        if (projections.has(message)) message.parts = message.parts.filter(part => {
          const id = part.type === 'candidate' ? nativeCandidateId(part) : undefined;
          if (shadowTool && (!id || !shadowFiles.get(shadowTool)?.has(id))) return false;
          if (!id) return true;
          if (visibleIds.has(id) || projectedIds.has(id)) return false;
          projectedIds.add(id);
          return true;
        });
        return message.parts.length > 0;
      });
    }
    projections.clear();
    needsFinal.clear();
    shadows.clear();
    shadowFiles.clear();
    visibleIds.clear();
  }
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
      const author = object(message.author);
      const toolName = text(author?.name);
      const metadata = object(message.metadata);
      const content = object(message.content);
      // The visible final record and its hidden commentary copy can share
      // a native image ID. Retain only that association from the hidden copy.
      if (author?.role === 'tool' && toolName && message.recipient === 'all' && message.channel === 'commentary' &&
          metadata?.is_visually_hidden_from_conversation === true && !metadata.is_redacted &&
          content?.content_type === 'multimodal_text' && Array.isArray(content.parts)) {
        const files = shadowFiles.get(toolName) ?? new Set<string>();
        for (const raw of content.parts) {
          const part = object(raw);
          const id = part?.content_type === 'image_asset_pointer' ? nativeId(part.asset_pointer) : undefined;
          if (id) files.add(id);
        }
        shadowFiles.set(toolName, files);
      }
      const normalized = eligible(message, previous, needsFinal, shadows, uploadedIds);
      previous = message;
      if (!normalized) continue;
      if (normalized.role === 'user') {
        for (const part of normalized.parts) {
          const id = part.type === 'candidate' ? nativeCandidateId(part) : undefined;
          if (id) uploadedIds.add(id);
        }
        finishExchange();
        current = { user: normalized, assistants: [] };
        exchanges.push(current);
      } else {
        if (!current) {
          current = { user: null, assistants: [] };
          exchanges.push(current);
        }
        const projection = object(message.author)?.role === 'tool' ||
          (message.channel && message.channel !== 'final') || (message.recipient && message.recipient !== 'all');
        if (projection) projections.add(normalized);
        else for (const part of normalized.parts) {
          const id = part.type === 'candidate' && part.category === 'created' && part.kind === 'image'
            ? nativeCandidateId(part) : undefined;
          if (id) visibleIds.add(id);
        }
        current.assistants.push(normalized);
      }
    }
  }
  finishExchange();
  if (exchanges[0]?.user === null && !exchanges[0].assistants.length) exchanges.shift();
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
