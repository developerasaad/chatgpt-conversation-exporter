// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import createDOMPurify, { type WindowLike } from 'dompurify';
import MarkdownIt, { type Token } from 'markdown-it';
import { archiveUrl } from './files.ts';
import { ExportError, messages, yieldToBrowser, type Conversation, type Format,
  object, text, whole, type CollectedFile, type FileReference, type Marker, type Message } from '../shared/model.ts';

const markdown = new MarkdownIt({ html: false });
const markdownBoundary = new MarkdownIt({ html: true });
const escape = markdown.utils.escapeHtml;
const mimeTypes: Record<Format, string> = {
  txt: 'text/plain;charset=utf-8', md: 'text/markdown;charset=utf-8',
  json: 'application/json;charset=utf-8', html: 'text/html;charset=utf-8',
};

// Protect notation that Markdown would otherwise interpret as escapes or emphasis.
markdown.inline.ruler.before('escape', 'math_source', (state, silent) => {
  const start = state.pos;
  const source = state.src;
  const opening = /^(?:\\\(|\\\[|\$\$|\$)/.exec(source.slice(start, start + 2))?.[0];
  if (!opening) return false;
  const closing = opening === '\\(' ? '\\)' : opening === '\\[' ? '\\]' : opening;
  const body = start + opening.length;
  if (opening === '$' && (/\s/u.test(source[body] ?? ' ') || source[start - 1] === '$')) return false;
  let end = source.indexOf(closing, body);
  while (end !== -1) {
    let backslashes = 0;
    for (let index = end - 1; source[index] === '\\'; index--) backslashes++;
    if (backslashes % 2 === 0 && (opening !== '$' ||
        (!/\s/u.test(source[end - 1] ?? ' ') && !/^[\d$]$/.test(source[end + 1] ?? '')))) break;
    end = source.indexOf(closing, end + closing.length);
  }
  if (end <= body || end + closing.length > state.posMax) return false;
  if (opening === '$' && source.slice(body, end).includes('\n')) return false;
  if (!silent) {
    const token = state.push('math_source', '', 0);
    token.content = source.slice(start, end + closing.length);
    if (state.env.scanSource) token.meta = { start, end: end + closing.length };
  }
  state.pos = end + closing.length;
  return true;
});
markdown.block.ruler.before('fence', 'math_block_source', (state, start, end, silent) => {
  if (state.sCount[start] === undefined || (state.sCount[start] ?? 0) - state.blkIndent >= 4) return false;
  const line = (index: number) => state.src.slice(
    (state.bMarks[index] ?? 0) + (state.tShift[index] ?? 0), state.eMarks[index],
  );
  const opening = line(start).trimEnd();
  if (opening !== '$$' && opening !== '\\[') return false;
  const closing = opening === '$$' ? '$$' : '\\]';
  let next = start + 1;
  while (next < end && line(next).trimEnd() !== closing) next++;
  if (next === end) return false;
  if (silent) return true;
  const token = state.push('math_block_source', '', 0);
  token.content = state.getLines(start, next + 1, state.blkIndent, false);
  token.map = [start, next + 1];
  state.line = next + 1;
  return true;
}, { alt: ['paragraph'] });

// The table rule truncates extra cells to the header width. Keep the source
// for that table when rendering it as a grid would discard conversation text.
markdown.core.ruler.before('inline', 'table_source', state => {
  if (!state.tokens.some(token => token.type === 'table_open')) return;
  const lines = state.src.split('\n');
  for (let index = 0; index < state.tokens.length; index++) {
    const table = state.tokens[index];
    if (table?.type !== 'table_open' || !table.map) continue;
    let columns = 0;
    let overflow = false;
    let end = index + 1;
    for (; end < state.tokens.length; end++) {
      const token = state.tokens[end];
      if (token?.type === 'table_close') break;
      if (token?.type === 'th_open') columns++;
      if (token?.type === 'tr_open' && columns && token.map) {
        const row = (lines[token.map[0]] ?? '').replace(/^\s*(?:>\s*)*/, '').trim()
          .replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
        if (row.split(/(?<!\\)\|/).length > columns) overflow = true;
      }
    }
    if (!overflow) continue;
    table.type = 'table_source';
    table.nesting = 0;
    table.content = lines.slice(...table.map).join('\n');
    state.tokens.splice(index + 1, end - index);
  }
});
markdown.renderer.rules.table_source = (tokens, index) => '<pre>' + escape(tokens[index]?.content ?? '') + '</pre>\n';

markdown.renderer.rules.math_source = (tokens, index) => escape(tokens[index]?.content ?? '');
markdown.renderer.rules.math_block_source = (tokens, index) =>
  '<div class="math">' + escape(tokens[index]?.content ?? '') + '</div>\n';

function safeLink(value: string): boolean {
  const parsed = URL.parse(value);
  return parsed?.protocol === 'https:' || parsed?.protocol === 'http:' || parsed?.protocol === 'mailto:';
}

// Parse links even when they can only be represented as literal destinations.
markdown.validateLink = () => true;
const sandboxUrl = /^sandbox:/i;
const normalizeLink = markdown.normalizeLink.bind(markdown);
// The sandbox validator must see the original percent escapes and delimiters.
markdown.normalizeLink = value => sandboxUrl.test(value) ? value : normalizeLink(value);
const parseDestination = markdown.helpers.parseLinkDestination;
markdown.helpers.parseLinkDestination = (source, start, end) => {
  if (!/^<?sandbox:/i.test(source.slice(start, start + 9))) return parseDestination(source, start, end);
  const raw = source.slice(start, end);
  const escaped = [...raw.matchAll(/\\ /g)];
  if (!escaped.length) return parseDestination(source, start, end);
  // Accept escaped spaces without changing the parser's link boundaries.
  const encoded = raw.replace(/\\ /g, '%20');
  const parsed = parseDestination(encoded, 0, encoded.length);
  if (!parsed.ok) return parsed;
  let added = 0;
  for (const match of escaped) {
    if (match.index + added >= parsed.pos) break;
    added++;
  }
  return { ...parsed, pos: start + parsed.pos - added };
};
function localPresentation(files: unknown, value: string): unknown {
  return files instanceof Map ? object(files.get(value))?.presentation : undefined;
}

type ArchiveFiles = ReadonlyMap<string, Pick<CollectedFile, 'path' | 'presentation'>>;

markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  if (!token) return '';
  const href = String(token.attrGet('href') ?? '');
  const local = localPresentation(env?.localFiles, href) === 'link';
  if (local) token.attrSet('download', '');
  return safeLink(href) || local ? renderer.renderToken(tokens, index, options) : '<span>';
};
markdown.renderer.rules.link_close = (tokens, index, _options, env) => {
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const opening = tokens[cursor];
    if (opening?.type === 'link_open') {
      const url = String(opening.attrGet('href') ?? '');
      return safeLink(url) || localPresentation(env?.localFiles, url) === 'link' ? '</a>' : '</span> (' + escape(url) + ')';
    }
  }
  return '';
};
// Capture positions from the existing parser rules. The sentinel locates the
// named rule through the public ruler API without depending on its JS name.
function trackInline(ruleName: string, tokenType: string): void {
  const sentinel = () => false;
  const sentinelName = 'source_position_' + ruleName;
  markdown.inline.ruler.before(ruleName, sentinelName, sentinel);
  const rules = markdown.inline.ruler.getRules('');
  const rule = rules[rules.indexOf(sentinel) + 1];
  if (!rule) throw new Error('Markdown rule unavailable');
  markdown.inline.ruler.disable(sentinelName);
  markdown.inline.ruler.at(ruleName, (state, silent) => {
    const start = state.pos;
    const before = state.tokens.length;
    const matched = rule(state, silent);
    if (matched && !silent && state.env.scanSource) {
      const token = state.tokens.slice(before).find(item => item.type === tokenType);
      if (token) token.meta = { ...object(token.meta), start, end: state.pos };
    }
    return matched;
  });
}
trackInline('image', 'image');
trackInline('link', 'link_open');
trackInline('autolink', 'link_open');
trackInline('backticks', 'code_inline');

markdown.core.ruler.before('strip_references', 'reference_positions', state => {
  if (state.env.scanSource) state.env.sourceDefinitions = state.tokens.filter(token => token.type === 'reference_definition');
});

export interface SourceSpan { start: number; end: number }
interface MarkdownImage extends SourceSpan { url: string; caption?: string }
interface SandboxLink extends SourceSpan { url: string; label?: string; caption?: string }
export function markdownSource(source: string): {
  images: MarkdownImage[]; code: SourceSpan[]; imageDefinitions: (SourceSpan & { sharedUrl?: string })[];
  sandboxLinks: SandboxLink[]; sandboxDefinitions: SourceSpan[];
} {
  const result: ReturnType<typeof markdownSource> = {
    images: [], code: [], imageDefinitions: [], sandboxLinks: [], sandboxDefinitions: [],
  };
  const env: { scanSource: true; sourceDefinitions?: Token[]; references?: Record<string, { href: string; title: string }> } = { scanSource: true };
  const tokens = markdown.parse(source, env);
  const offsets = [0];
  for (const match of source.matchAll(/\r\n|\r|\n/g)) offsets.push(match.index + match[0].length);
  const lines = source.split(/\r\n|\r|\n/);
  const images = new Set<string>();
  const links = new Set<string>();
  const definitions = new Map<string, SourceSpan[]>();
  let tableRow: number | undefined;
  let tableColumn = 0;
  for (const token of [...tokens, ...(env.sourceDefinitions ?? [])]) {
    if (token.type === 'tr_open') {
      tableRow = token.map?.[0];
      tableColumn = 0;
    } else if (token.type === 'tr_close') {
      tableRow = undefined;
    }
    if (token.map) {
      const { 0: startLine, 1: endLine } = token.map;
      const span = { start: offsets[startLine] ?? source.length, end: offsets[endLine] ?? source.length };
      if (['fence', 'code_block', 'math_block_source', 'table_source'].includes(token.type)) result.code.push(span);
      const label = text(object(token.meta)?.label);
      if (token.type === 'reference_definition' && label) {
        const entries = definitions.get(label) ?? [];
        entries.push(span);
        definitions.set(label, entries);
      }
    }
    if (token.type !== 'inline' || !token.children) continue;
    const row = token.map?.[0] ?? tableRow;
    if (row === undefined) continue;

    const columns: { start: number; end: number; offset: number; escapes: number[] }[] = [];
    let cursor = 0;
    for (const [index, line] of token.content.split('\n').entries()) {
      const raw = lines[row + index] ?? '';
      const from = tableRow === row ? tableColumn : 0;
      const escapes: number[] = [];
      let searchable = raw.slice(from);
      let column = searchable.indexOf(line);
      if (column < 0 && tableRow === row) {
        searchable = searchable.replace(/\\(?=\|)/g, (_match, position: number) => {
          escapes.push(position - escapes.length);
          return '';
        });
        column = searchable.indexOf(line);
      }
      if (column < 0) break;
      const offset = (offsets[row + index] ?? 0) + from + column;
      columns.push({ start: cursor, end: cursor + line.length, offset,
        escapes: escapes.filter(position => position >= column).map(position => position - column) });
      cursor += line.length + 1;
      if (tableRow === row) {
        tableColumn += column + line.length + escapes.filter(position => position < column + line.length).length;
      }
    }
    function sourceOffset(position: number): number | undefined {
      const line = columns.find(line => position >= line.start && position <= line.end);
      if (!line) return;
      const relative = position - line.start;
      return line.offset + relative + line.escapes.filter(escape => escape < relative).length;
    }
    for (const [index, inner] of token.children.entries()) {
      const meta = object(inner.meta);
      const label = text(meta?.label);
      if (inner.type === 'link_open' && label) links.add(label);
      if (!meta || !whole(meta.start) || !whole(meta.end)) continue;
      const start = sourceOffset(meta.start);
      const end = sourceOffset(meta.end);
      if (start === undefined || end === undefined || start >= end) continue;
      if (inner.type === 'code_inline' || inner.type === 'math_source') result.code.push({ start, end });
      if (inner.type === 'link_open') {
        const url = String(inner.attrGet('href') ?? '');
        if (sandboxUrl.test(url)) {
          const close = token.children.findIndex((child, position) =>
            position > index && child.type === 'link_close' && child.level === inner.level);
          const label = close < 0 ? '' : token.children.slice(index + 1, close).map(child =>
            child.type === 'code_inline' || child.type === 'math_source' ? child.content :
              markdown.renderer.renderInlineAsText([child], markdown.options, {})).join('').trim();
          const caption = text(inner.attrGet('title'));
          result.sandboxLinks.push({ start, end, url, ...(label ? { label } : {}), ...(caption ? { caption } : {}) });
        }
      }
      if (inner.type !== 'image' || source.slice(start, start + 2) !== '![') continue;
      if (label) images.add(label);
      const caption = [markdown.renderer.renderInlineAsText(inner.children ?? [], markdown.options, {}),
        inner.attrGet('title')].filter(Boolean).join(' · ');
      result.images.push({ start, end, url: String(inner.attrGet('src') ?? ''), ...(caption ? { caption } : {}) });
    }
  }
  for (const label of images) {
    const sharedUrl = links.has(label) ? env.references?.[label]?.href : undefined;
    for (const span of definitions.get(label) ?? []) {
      result.imageDefinitions.push({ ...span, ...(sharedUrl ? { sharedUrl } : {}) });
    }
  }
  for (const [label, spans] of definitions) {
    if (sandboxUrl.test(env.references?.[label]?.href ?? '')) result.sandboxDefinitions.push(...spans);
  }
  return result;
}

function literalImage(token?: Token): string {
  const label = inlineText(token?.children ?? []) || token?.content || 'image';
  const destination = token?.attrGet('src') ?? '';
  const title = token?.attrGet('title');
  return '[Image: ' + label + ' (' + destination + ')' + (title ? ' "' + title + '"' : '') + ']';
}
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const path = String(token?.attrGet('src') ?? '');
  if (token && localPresentation(env?.localFiles, path) === 'image') {
    token.attrSet('alt', renderer.renderInlineAsText(token.children ?? [], options, env) || 'Image');
    return renderer.renderToken(tokens, index, options);
  }
  return escape(literalImage(token));
};

function inlineText(tokens: Token[], localFiles?: ArchiveFiles): string {
  let result = '';
  const links: { href: string; title: string | null; start: number }[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case 'text':
      case 'code_inline':
      case 'math_source':
        result += token.content;
        break;
      case 'softbreak':
      case 'hardbreak':
        result += '\n';
        break;
      case 'link_open':
        links.push({ href: String(token.attrGet('href') ?? ''), title: String(token.attrGet('title') ?? ''), start: result.length });
        break;
      case 'link_close': {
        const link = links.pop();
        if (link) {
          const file = localFiles?.get(link.href);
          if (file?.presentation === 'link') {
            const label = result.slice(link.start);
            result = result.slice(0, link.start) + (file.path.startsWith('files/created/') && label !== file.path.split('/').at(-1)
              ? label + ' ' : '') + '[File: ' + file.path + ']';
          }
          else {
            if (result.slice(link.start) !== link.href) result += ' (' + link.href + ')';
            if (link.title) result += ' "' + link.title + '"';
          }
        }
        break;
      }
      case 'image':
        const path = String(token.attrGet('src') ?? '');
        const file = localFiles?.get(path);
        result += file?.presentation === 'image' ? '[Image: ' + file.path + ']' : literalImage(token);
        break;
      default:
        result += token.content;
    }
  }
  return result;
}

export function plainText(source: string, localFiles?: ArchiveFiles): string {
  const lines = source.split(/\r\n|\r|\n/);
  const edits: { start: number; end: number; lines: string[] }[] = [];
  const tokens = markdown.parse(source, {});
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token?.map) continue;
    const [start, end] = token.map;
    if (token.type === 'table_open') {
      const rows: string[] = [];
      let cells: string[] = [];
      let columns = 0;
      while (++index < tokens.length) {
        const cell = tokens[index];
        if (cell?.type === 'table_close') break;
        if (cell?.type === 'tr_open') cells = [];
        if (cell?.type === 'inline') cells.push(inlineText(cell.children ?? [], localFiles));
        if (cell?.type === 'tr_close') {
          columns ||= cells.length;
          rows.push('| ' + cells.join(' | ') + ' |');
        }
      }
      if (rows.length > 1) rows.splice(1, 0, '| ' + Array<string>(columns).fill('---').join(' | ') + ' |');
      const first = lines[start] ?? '';
      const prefix = /^([ \t]*(?:>[ \t]*)*)/.exec(first)?.[0] ?? '';
      edits.push({ start, end, lines: rows.map(row => prefix + row) });
    } else if (token.type === 'fence') {
      const first = lines[start] ?? '';
      const markerIndex = first.indexOf(token.markup);
      const indentation = markerIndex >= 0 ? first.slice(0, markerIndex) : '';
      const language = token.info.trim();
      const code = token.content.endsWith('\n') ? token.content.slice(0, -1) : token.content;
      const body = code.split('\n').map(line => indentation + line);
      if (language) body.unshift(indentation + '[' + language + ']');
      edits.push({ start, end, lines: body });
    } else if (token.type === 'inline' && token.children) {
      const original = token.content.split('\n');
      const converted = inlineText(token.children, localFiles).split('\n');
      const replacement = lines.slice(start, end);
      const heading = tokens[index - 1]?.type === 'heading_open';
      if (original.length !== converted.length) continue;
      for (const [offset, line] of original.entries()) {
        const input = replacement[offset];
        const rendered = converted[offset];
        if (input === undefined || rendered === undefined || !line) continue;
        const column = input.indexOf(line);
        if (column < 0) continue;
        const before = input.slice(0, column);
        const after = input.slice(column + line.length);
        replacement[offset] = heading
          ? before.replace(/#{1,6}[ \t]+$/, '') + rendered
          : before + rendered + after;
      }
      edits.push({ start, end, lines: heading ? replacement.slice(0, original.length) : replacement });
    }
  }
  const output: string[] = [];
  let offset = 0;
  for (const edit of edits) {
    if (edit.start < offset) continue;
    for (; offset < edit.start; offset++) output.push(lines[offset] ?? '');
    for (const line of edit.lines) output.push(line);
    offset = edit.end;
  }
  for (; offset < lines.length; offset++) output.push(lines[offset] ?? '');
  return output.join('\n');
}

function safeMarkdown(source: string, localFiles: ArchiveFiles, preserveLiteral: boolean): string {
  const automaticAsset = /<(?:img|image|source|input|video|audio|object|embed|iframe|link)\b[^<>]*>/gi;
  if (!source.includes('![') && !/sandbox:/i.test(source) && !automaticAsset.test(source)) return source;
  const { code, images, sandboxLinks, sandboxDefinitions } = markdownSource(source);
  const original = source;
  const edits = images.filter(image => localFiles.get(image.url)?.presentation !== 'image').map(image => ({
    start: image.start, end: image.end,
    value: preserveLiteral ? '\\' + source.slice(image.start, image.end)
      : '[Image unavailable]' + (image.caption ? ' (' + markdownLiteral(image.caption) + ')' : ''),
  }));
  const definitionStarts = sandboxDefinitions.flatMap(({ start, end }) => {
    const bracket = source.indexOf('[', start);
    return bracket >= start && bracket < end ? [bracket] : [];
  });
  for (const start of [...definitionStarts, ...sandboxLinks.map(link => link.start)]) {
    edits.push({ start, end: start, value: '\\' });
  }
  for (const { start, end, value } of edits.sort((left, right) => right.start - left.start)) {
    source = source.slice(0, start) + value + source.slice(end);
  }
  automaticAsset.lastIndex = 0;
  // Recompute literal offsets only if the neutralization above moved any tags.
  const literal = source === original ? code : markdownSource(source).code;
  return source.replace(automaticAsset, (tag: string, start: number) =>
    literal.some(range => start >= range.start && start < range.end) ? tag : '&lt;' + tag.slice(1));
}

function closeMarkdown(source: string): string {
  // A trailing HTML block or fence can otherwise swallow the next role heading.
  const token = markdownBoundary.parse(source, {}).at(-1);
  const map = token?.map;
  if (!token || !map) return source;
  if (token.type === 'fence') {
    const lines = source.split(/\r\n|\r|\n/);
    const lastLine = lines[map[1] - 1] ?? '';
    const close = new RegExp('^ {0,3}' + token.markup[0] + '{' + token.markup.length + ',}[ \\t]*$');
    if (map[1] - map[0] === 1 || !close.test(lastLine)) return source + '\n' + token.markup;
  }
  if (token.type === 'html_block') {
    const block = token.content;
    const rawTag = /^\s*<(script|pre|style|textarea)(?:\s|>|$)/i.exec(block)?.[1];
    if (rawTag && !new RegExp('</' + rawTag + '>', 'i').test(block)) return source + '\n</' + rawTag + '>';
    const terminators = [
      ['<!--', '-->'], ['<?', '?>'], ['<![CDATA[', ']]>'],
    ] as const;
    for (const [opening, closing] of terminators) {
      if (block.trimStart().startsWith(opening) && !block.includes(closing)) return source + '\n' + closing;
    }
    if (/^\s*<![A-Z]/i.test(block) && !block.includes('>')) return source + '\n>';
  }
  return source;
}

function markerDescription(part: Marker): string {
  return part.description ?? (part.reason === 'omitted' ? 'File omitted'
    : part.reason === 'unavailable' ? 'File unavailable' : 'Unsupported message content');
}

function roleLabel(message: Message): string {
  return message.role === 'user' ? 'User' : 'ChatGPT';
}

function markdownLiteral(value: string): string {
  // Bracket escapes would also be interpreted as math delimiters.
  return value.replace(/[&\[\]]/g, character => '&#' + character.charCodeAt(0) + ';')
    .replace(/[!*_<>|~`\\]/g, '\\$&').replace(/[\r\n]+/g, ' ');
}

function referenceUrl(part: FileReference, archive: ArchiveFiles): string {
  const url = archiveUrl(part.path, part.category);
  if (archive.get(url)?.presentation !== part.presentation) throw new ExportError('file');
  return url;
}

function messageBody(message: Message, format: 'txt' | 'md' | 'html', archive: ArchiveFiles): string {
  const blocks: string[] = [];
  let source = '';
  const localFiles = new Map<string, FileReference>();
  function flush() {
    if (!source) return;
    blocks.push(format === 'html' ? markdown.render(source, { localFiles })
      : format === 'txt' ? plainText(source, localFiles)
      : closeMarkdown(safeMarkdown(source, localFiles, message.role === 'user')));
    source = '';
    localFiles.clear();
  }
  for (const part of message.parts) {
    if (!part.join) flush();
    if (part.type === 'text') {
      source += part.literal ? markdownLiteral(part.text) : part.text;
    } else if (part.type === 'file') {
      const url = referenceUrl(part, archive);
      localFiles.set(url, part);
      source += (part.presentation === 'image' ? '!' : '') + '[' + markdownLiteral(part.name) + '](' + url + ')';
    } else {
      const content = markdownLiteral(markerDescription(part));
      source += format === 'md' ? (part.join ? '\\[' : '[') + content + ']'
        : '&#91;' + content + '&#93;';
    }
  }
  flush();
  return blocks.join('\n\n');
}

const htmlPolicy = "default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
const htmlStyle = `
:root{color-scheme:light;background:#fff;color:#18181b;font:16px/1.6 system-ui,sans-serif}
main{max-width:52rem;margin:2rem auto;padding:0 1.25rem;overflow-wrap:anywhere}
h1,h2,h3{line-height:1.25}section{border-top:1px solid #e4e4e7;padding:1rem 0}
section>h2:first-child{font-size:1.1rem}pre{overflow:auto;white-space:pre;background:#f4f4f5;padding:1rem}
code{font-family:ui-monospace,monospace}table{border-collapse:collapse}th,td{border:1px solid #d4d4d8;padding:.35rem .65rem}
blockquote{margin-inline:0;border-inline-start:3px solid #d4d4d8;padding-inline-start:1rem}
img{max-width:100%;height:auto}.math{white-space:pre-wrap}.marker{color:#52525b}
`.trim();

export async function formatDocument(
  conversation: Conversation, format: Format, signal: AbortSignal, htmlWindow?: WindowLike, files: CollectedFile[] = [],
): Promise<Blob> {
  signal.throwIfAborted();
  const archive = new Map(files.map(file => [archiveUrl(file.path, file.category), file]));
  const chunks: string[] = [];
  let index = 0;
  if (format === 'json') {
    chunks.push('{\n  "schemaVersion": 3,\n  "title": ' + JSON.stringify(conversation.title) + ',\n  "exchanges": [\n');
    for (const exchange of conversation.exchanges) {
      if (index % 64 === 0) await yieldToBrowser(signal);
      if (index++) chunks.push(',\n');
      for (const message of messages({ title: conversation.title, exchanges: [exchange] })) {
        for (const part of message.parts) if (part.type === 'file') referenceUrl(part, archive);
      }
      chunks.push('    ' + JSON.stringify(exchange, (key, value) => key === 'join' || key === 'literal' ? undefined : value, 2).replaceAll('\n', '\n    '));
    }
    chunks.push('\n  ]\n}\n');
  } else if (format === 'html') {
    if (!htmlWindow) throw new ExportError('file');
    const purifier = createDOMPurify(htmlWindow);
    if (!purifier.isSupported) throw new ExportError('file');
    purifier.addHook('uponSanitizeAttribute', (node, attribute) => {
      if (attribute.attrName === 'src') {
        attribute.keepAttr = node.nodeName === 'IMG' && archive.get(attribute.attrValue)?.presentation === 'image';
      }
      if (attribute.attrName === 'href') {
        attribute.keepAttr = node.nodeName === 'A' &&
          (safeLink(attribute.attrValue) || archive.get(attribute.attrValue)?.presentation === 'link');
      }
      if (attribute.attrName === 'download') {
        attribute.keepAttr = node.nodeName === 'A' &&
          archive.get(node.getAttribute('href') ?? '')?.presentation === 'link';
      }
    });
    chunks.push('<!doctype html>\n<html lang="en"><head><meta charset="utf-8">\n',
      '<meta http-equiv="Content-Security-Policy" content="' + escape(htmlPolicy) + '">\n',
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n',
      '<title>' + escape(conversation.title) + '</title>\n<style>' + htmlStyle +
      '</style></head><body><main>\n<h1 dir="auto">' + escape(conversation.title) + '</h1>\n');
    for (const message of messages(conversation)) {
      if (index++ % 32 === 0) await yieldToBrowser(signal);
      const safe = purifier.sanitize('<section><h2>' + roleLabel(message) + '</h2><div dir="auto">' +
        messageBody(message, format, archive) + '</div></section>', {
        ALLOWED_TAGS: ['section', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr',
          'a', 'strong', 'em', 's', 'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'table', 'thead',
          'tbody', 'tr', 'th', 'td', 'img'],
        ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'start', 'class', 'dir', 'download'],
        ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
      });
      chunks.push(safe + '\n');
    }
    chunks.push('</main></body></html>\n');
  } else {
    for (const message of messages(conversation)) {
      if (index % 64 === 0) await yieldToBrowser(signal);
      if (index++) chunks.push(format === 'md' ? '\n\n---\n\n' : '\n\n');
      const label = roleLabel(message);
      chunks.push(format === 'md' ? '## ' + label + '\n\n' : label + ':\n',
        messageBody(message, format, archive));
    }
    chunks.push('\n');
  }
  signal.throwIfAborted();
  return new Blob(chunks, { type: mimeTypes[format] });
}

