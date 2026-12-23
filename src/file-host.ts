// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { fileLimit, object, whole } from './model.ts';
import { boundSource, jobId, sameSource, type BoundSource } from './protocol.ts';

interface Transfer {
  id: string;
  source: BoundSource;
  size: number;
  url?: string;
}

export function createFileHost(
  extensionId: string,
  createUrl: (blob: Blob) => string,
  revokeUrl: (url: string) => void,
) {
  let transfer: Transfer | undefined;

  function release(): void {
    if (transfer?.url) revokeUrl(transfer.url);
    transfer = undefined;
  }

  function receive(value: unknown, sender: chrome.runtime.MessageSender): object | undefined {
    const data = object(value);
    if (data?.target !== 'file' || sender.id !== extensionId) return;
    if (data.kind === 'store') {
      if (!transfer || transfer.id !== data.id || transfer.url || !sameSource(transfer.source, sender) ||
          !(data.blob instanceof Blob) || data.blob.size !== transfer.size) return { ok: false };
      try {
        transfer.url = createUrl(data.blob);
        return { ok: true };
      } catch {
        return { ok: false };
      }
    }
    // Only extension contexts without a source tab can control the file host.
    if (sender.tab) return;
    if (data.kind === 'release') {
      release();
      return { ok: true };
    }
    if (data.kind === 'lookup') {
      return transfer && transfer.id === data.id ? { url: transfer.url } : { ok: false };
    }
    if (data.kind === 'arm') {
      const source = boundSource(data.source);
      if (!source || !jobId(data.id) || !whole(data.size) || data.size === 0 ||
          data.size > fileLimit || transfer) return { ok: false };
      transfer = { id: data.id, source, size: data.size };
      return { ok: true };
    }
    return undefined;
  }

  return { receive, release };
}
