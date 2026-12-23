// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import createDOMPurify, { type WindowLike } from 'dompurify';
import MarkdownIt, { type Token } from 'markdown-it';
import { imagePath } from './images.ts';
import { ExportError, messages, yieldToBrowser, type Conversation, type Format,
  type Marker, type Message, type Part } from './model.ts';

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
  if (!silent) state.push('math_source', '', 0).content = source.slice(start, end + closing.length);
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
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  const token = tokens[index];
  if (!token) return '';
  return safeLink(String(token.attrGet('href') ?? '')) ? renderer.renderToken(tokens, index, options) : '<span>';
};
markdown.renderer.rules.link_close = (tokens, index) => {
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const opening = tokens[cursor];
    if (opening?.type === 'link_open') {
      const url = String(opening.attrGet('href') ?? '');
      return safeLink(url) ? '</a>' : '</span> (' + escape(url) + ')';
    }
  }
  return '';
};
function literalImage(token?: Token): string {
  const label = inlineText(token?.children ?? []) || token?.content || 'image';
  const destination = token?.attrGet('src') ?? '';
  const title = token?.attrGet('title');
  return '[Image: ' + label + ' (' + destination + ')' + (title ? ' "' + title + '"' : '') + ']';
}
markdown.renderer.rules.image = (tokens, index) => escape(literalImage(tokens[index]));

function inlineText(tokens: Token[]): string {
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
          if (result.slice(link.start) !== link.href) result += ' (' + link.href + ')';
          if (link.title) result += ' "' + link.title + '"';
        }
        break;
      }
      case 'image':
        result += literalImage(token);
        break;
      default:
        result += token.content;
    }
  }
  return result;
}

export function plainText(source: string): string {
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
        if (cell?.type === 'inline') cells.push(inlineText(cell.children ?? []));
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
      const converted = inlineText(token.children).split('\n');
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

function marker(part: Marker): string {
  if (part.reason === 'omitted') return '[Image omitted — image export disabled]';
  if (part.reason === 'unavailable') return '[Image unavailable]';
  return '[' + (part.description ?? 'Unsupported message content') + ']';
}

function roleLabel(message: Message): string {
  return message.role === 'user' ? 'User' : 'ChatGPT';
}

function messageBody(parts: Part[], format: 'txt' | 'md' | 'html'): string {
  const blocks: string[] = [];
  let texts: string[] = [];
  function flush() {
    if (!texts.length) return;
    const source = texts.join('\n\n');
    blocks.push(format === 'html' ? markdown.render(source) : format === 'txt' ? plainText(source) : closeMarkdown(source));
    texts = [];
  }
  for (const part of parts) {
    if (part.type === 'text') {
      texts.push(part.text);
      continue;
    }
    flush();
    if (part.type === 'image') {
      if (!imagePath(part.path)) throw new ExportError('file');
      if (format === 'html') blocks.push('<p><img alt="Conversation image" src="' + part.path + '"></p>');
      else if (format === 'md') blocks.push('![Image](' + part.path + ')');
      else blocks.push('[Image: ' + part.path + ']');
    } else {
      const content = marker(part);
      blocks.push(format === 'html' ? '<p class="marker">' + escape(content) + '</p>' : content);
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
img{display:block;max-width:100%;height:auto}.math{white-space:pre-wrap}.marker{color:#52525b}
`.trim();

export async function formatDocument(
  conversation: Conversation, format: Format, signal: AbortSignal, htmlWindow?: WindowLike,
): Promise<Blob> {
  signal.throwIfAborted();
  const chunks: string[] = [];
  let index = 0;
  if (format === 'json') {
    chunks.push('{\n  "schemaVersion": 1,\n  "title": ' + JSON.stringify(conversation.title) + ',\n  "exchanges": [\n');
    for (const exchange of conversation.exchanges) {
      if (index % 64 === 0) await yieldToBrowser(signal);
      if (index++) chunks.push(',\n');
      chunks.push('    ' + JSON.stringify(exchange, null, 2).replaceAll('\n', '\n    '));
    }
    chunks.push('\n  ]\n}\n');
  } else if (format === 'html') {
    if (!htmlWindow) throw new ExportError('file');
    const purifier = createDOMPurify(htmlWindow);
    if (!purifier.isSupported) throw new ExportError('file');
    purifier.addHook('uponSanitizeAttribute', (_node, attribute) => {
      if (attribute.attrName === 'src') attribute.keepAttr = imagePath(attribute.attrValue);
      if (attribute.attrName === 'href') attribute.keepAttr = safeLink(attribute.attrValue);
    });
    chunks.push('<!doctype html>\n<html lang="en"><head><meta charset="utf-8">\n',
      '<meta http-equiv="Content-Security-Policy" content="' + escape(htmlPolicy) + '">\n',
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n',
      '<title>' + escape(conversation.title) + '</title>\n<style>' + htmlStyle +
      '</style></head><body><main>\n<h1 dir="auto">' + escape(conversation.title) + '</h1>\n');
    for (const message of messages(conversation)) {
      if (index++ % 32 === 0) await yieldToBrowser(signal);
      const safe = purifier.sanitize('<section><h2>' + roleLabel(message) + '</h2><div dir="auto">' +
        messageBody(message.parts, format) + '</div></section>', {
        ALLOWED_TAGS: ['section', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr',
          'a', 'strong', 'em', 's', 'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'table', 'thead',
          'tbody', 'tr', 'th', 'td', 'img'],
        ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'start', 'class', 'dir'],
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
        messageBody(message.parts, format));
    }
    chunks.push('\n');
  }
  signal.throwIfAborted();
  return new Blob(chunks, { type: mimeTypes[format] });
}

