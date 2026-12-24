// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

export const url = 'https://chatgpt.com/c/test-conversation';
export const chat = { id: 'test-conversation', url };
export const root = '/backend-api/conversations/test-conversation';
export const legacy = '/backend-api/conversation/test-conversation';
export const sandboxRoute = legacy + '/interpreter/download';
export const estuary = '/backend-api/estuary/content';
export const session = '/api/auth/session';
export const assetId = 'file_example01';
export const secondAssetId = 'file_example02';
export const png = new Uint8Array(readFileSync(new URL('../src/assets/icons/16.png', import.meta.url)));
export const gif = Uint8Array.from(Buffer.from(
  '47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex',
));
export const signal = () => new AbortController().signal;

export function record(id, role, content, fields = {}) {
  return {
    ...(id === undefined ? {} : { id }), author: { role }, recipient: 'all',
    ...(role === 'assistant' ? { channel: 'final' } : {}),
    content: typeof content === 'string' ? { content_type: 'text', parts: [content] } : content,
    ...fields,
  };
}

export function multimodal(...parts) {
  return { content_type: 'multimodal_text', parts };
}

export function image(id, scheme = 'sediment') {
  return { content_type: 'image_asset_pointer', asset_pointer: scheme + '://' + id };
}

export function page(messages, previous = false, cursor = null, fields = {}) {
  return {
    messages, page_info: { has_previous_page: previous, has_next_page: false, start_cursor: cursor },
    ...fields,
  };
}

export function json(value) {
  return Response.json(value);
}

// Publicly reported sandbox success shape from yeyulingfeng.com/a/466927.html.
// The URL identity and signature are placeholders. Test overrides exercise
// optional metadata and validation; they are not captures of a live session.
export function sandboxMetadata(id, fields = {}) {
  return json({
    status: 'success', download_url: 'https://chatgpt.com' + estuary + '?id=' + id + '&sig=fixture-only',
    file_name: null, metadata: null, mime_type: null, file_size_bytes: null, ...fields,
  });
}

export function status(code, headers) {
  return new Response('service error fixture', { status: code, headers });
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((okay, fail) => { resolve = okay; reject = fail; });
  return { promise, resolve, reject };
}

export function simulated(route) {
  const calls = [];
  const fetch = async (url, options) => {
    assert.equal(url.origin, 'https://chatgpt.com');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal instanceof AbortSignal);
    calls.push(url.pathname + url.search);
    if (url.pathname === session) {
      assert.equal(options.headers.has('Authorization'), false);
      return json({ accessToken: 'test-token', user: { id: 'test-user' } });
    }
    assert.equal(options.headers.get('Authorization'), 'Bearer test-token');
    return route(url, options);
  };
  return { fetch, calls };
}
