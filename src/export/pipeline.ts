// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import { createAcquisition } from '../conversation/acquisition.ts';
import { countMessages, normalize, select } from '../conversation/extraction.ts';
import { formatDocument } from './formats.ts';
import { archiveKey, archivePath, collectFiles } from './files.ts';
import {
  archiveEntryLimit, ExportError, fileLimit, filename, individualFileLimit, safeFilename, yieldToBrowser,
  type CollectedFile, type Options,
} from '../shared/model.ts';
import type { FileInfo, Progress } from '../shared/protocol.ts';

export async function packageFile(
  document: Blob, documentName: string, files: CollectedFile[], signal: AbortSignal,
): Promise<Blob> {
  signal.throwIfAborted();
  if (!safeFilename(documentName) || documentName.endsWith('.zip') || !document.size) {
    throw new ExportError('file');
  }
  if (files.length + 1 > archiveEntryLimit || document.size + files.reduce((sum, file) => sum + file.blob.size, 0) > fileLimit) {
    throw new ExportError('size');
  }
  if (!files.length) return document;

  const entries = new Set<string>();
  for (const file of files) {
    const key = archiveKey(file.path);
    if (!archivePath(file.path, file.category) || entries.has(key) ||
        file.blob.size === 0 && (file.category !== 'attachments' || file.presentation !== 'link')) throw new ExportError('file');
    if (file.blob.size > individualFileLimit) throw new ExportError('size');
    entries.add(key);
  }
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let complete = false;
  let archiveError = false;
  let finalSize = 0;
  const zip = new Zip((error, bytes, final) => {
    if (error) archiveError = true;
    else if (bytes.buffer instanceof ArrayBuffer) {
      finalSize += bytes.byteLength;
      if (finalSize <= fileLimit) {
        chunks.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        complete = final;
      }
    } else {
      archiveError = true;
    }
  });
  async function add(blob: Blob, entry: ZipDeflate | ZipPassThrough): Promise<void> {
    entry.mtime = new Date(1980, 0, 1);
    zip.add(entry);
    const block = 256 * 1024;
    if (blob.size === 0) entry.push(new Uint8Array(0), true);
    for (let offset = 0; offset < blob.size; offset += block) {
      signal.throwIfAborted();
      if (archiveError) throw new ExportError('file');
      if (finalSize > fileLimit) throw new ExportError('size');
      const bytes = await blob.slice(offset, offset + block).arrayBuffer();
      signal.throwIfAborted();
      entry.push(new Uint8Array(bytes), offset + block >= blob.size);
      await yieldToBrowser(signal);
    }
  }
  try {
    await add(document, new ZipDeflate(documentName, { level: 6 }));
    for (const file of files) await add(file.blob, new ZipPassThrough(file.path));
    signal.throwIfAborted();
    if (finalSize > fileLimit) throw new ExportError('size');
    zip.end();
    if (finalSize > fileLimit) throw new ExportError('size');
    if (archiveError || !complete) throw new ExportError('file');
    return new Blob(chunks, { type: 'application/zip' });
  } finally {
    zip.terminate();
  }
}

type AcquisitionContext = Parameters<typeof createAcquisition>[0];
interface ExportContext extends Omit<AcquisitionContext, 'progress' | 'requestProgress'> {
  options: Options;
  report: (progress: Progress) => void;
  htmlWindow?: Parameters<typeof formatDocument>[3];
}

export async function exportConversation(context: ExportContext): Promise<{ blob: Blob; info: FileInfo }> {
  const { report, options, signal } = context;
  let progress: Progress = { stage: 'retrieving', pages: 0, records: 0 };
  function update(value: Progress) {
    progress = value;
    report(progress);
  }
  const source = createAcquisition({
    ...context,
    progress: (pages, records) => update({ stage: 'retrieving', pages, records }),
    requestProgress: request => {
      if (progress.stage === 'retrieving' || progress.stage === 'formatting' ||
          (progress.stage === 'files' && request && (request.attempt > 1 || request.delay !== undefined))) {
        const { request: _, ...current } = progress;
        update(request ? { ...current, request } : current);
      }
    },
  });
  update(progress);
  const history = await source.load();
  update({ stage: 'processing' });
  const conversation = select(await normalize(history, signal), options.range);
  history.chunks.length = 0;
  source.check();
  const result = await collectFiles(conversation, options.files, source, signal,
    (done, total) => update({ stage: 'files', done, total }));
  update({ stage: 'formatting' });
  const document = await formatDocument(result.conversation, options.format, signal, context.htmlWindow, result.files);
  const documentName = filename(conversation.title, options.range, options.format);
  if (result.files.length) update({ stage: 'formatting', packaging: true });
  const blob = await packageFile(document, documentName, result.files, signal);
  const savedFiles = result.files.length;
  result.files.length = 0;
  update({ stage: 'formatting', checking: true });
  await source.verify();
  const info: FileInfo = {
    name: blob.type === 'application/zip' ? filename(conversation.title, options.range, 'zip') : documentName,
    size: blob.size, exchanges: result.conversation.exchanges.filter(exchange => exchange.user !== null).length,
    messages: countMessages(result.conversation), files: savedFiles, warnings: result.warnings,
  };
  return { info, blob };
}
