// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import {
  errorCode, ExportError, failureCode, object, optionsFrom, safeFilename, savedChat, whole,
  type ErrorCode, type Options,
} from '../shared/model.ts';
import {
  active, boundSource, fileFrom, jobId, jobSchema, progressFrom, sameSource, storedJob,
  type BoundSource, type Job, type JobState,
} from '../shared/protocol.ts';

interface DownloadItem {
  id: number;
  url: string;
  state: 'in_progress' | 'interrupted' | 'complete';
  error?: string;
  filename?: string;
}

export interface CoordinatorPlatform {
  extensionId: string;
  popupUrl: string;
  load(): Promise<unknown>;
  save(job?: Job): Promise<void>;
  remember(options: Options): Promise<void>;
  tab(tabId: number): Promise<Pick<chrome.tabs.Tab, 'url' | 'pendingUrl' | 'active' | 'discarded'>>;
  inject(tabId: number): Promise<string>;
  tellSource(source: BoundSource, message: object): Promise<unknown>;
  openFile(jobId: string, source: BoundSource, size: number): Promise<void>;
  fileUrl(jobId: string): Promise<string | undefined>;
  closeFile(): Promise<void>;
  download(url: string, filename: string): Promise<number>;
  findDownload(query: { id: number } | { url: string }): Promise<DownloadItem | undefined>;
  cancelDownload(id: number): Promise<void>;
  newId(): string;
}

const acceptedStages: Record<string, string[]> = {
  validating: ['retrieving'],
  retrieving: ['retrieving', 'processing'],
  processing: ['files', 'formatting'],
  files: ['files', 'formatting'],
  formatting: ['formatting'],
};

const ok = { ok: true } as const;
const rejected = (error: ErrorCode) => ({ ok: false as const, error });

export function createCoordinator(platform: CoordinatorPlatform) {
  let current: Job | undefined;
  let initialized = false;
  let restoredId: string | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let launch: string | undefined;
  let cancelIntent: string | undefined;
  let invalidSource: string | undefined;
  let closingFile: Promise<void> | undefined;

  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const pending = queue.then(async () => {
      if (!initialized) {
        const stored = await platform.load();
        current = storedJob(stored);
        restoredId = current?.id;
        if (stored !== undefined && (!current || current.state.stage === 'failed' && current.state.error === 'interrupted')) {
          await platform.save(current);
        }
        await restore();
        initialized = true;
      }
      return run();
    });
    queue = pending.catch(() => {});
    return pending;
  }

  async function save(job?: Job): Promise<void> {
    await platform.save(job);
    current = job;
  }

  function releaseFile(): void {
    // Only the next file handoff needs to wait for the old document to close.
    closingFile ??= platform.closeFile().catch(error => {
      console.warn('Could not close the export download document.', error);
    }).finally(() => { closingFile = undefined; });
  }

  async function probe(job: Job): Promise<ErrorCode | undefined> {
    const source = boundSource(job.source);
    if (!source) return 'interrupted';
    if (invalidSource === job.id) return 'changed';
    try {
      const tab = await platform.tab(source.tabId);
      if (tab.discarded || savedChat(tab.url)?.url !== source.url ||
          (tab.pendingUrl !== undefined && savedChat(tab.pendingUrl)?.url !== source.url)) return 'changed';
      const reply = object(await platform.tellSource(source, { kind: 'probe', id: job.id, url: source.url }));
      if (invalidSource === job.id) return 'changed';
      if (reply?.running === true) return;
      return errorCode(reply?.error) ? reply.error : 'interrupted';
    } catch {
      return 'interrupted';
    }
  }

  async function finish(state: JobState, job: Job): Promise<void> {
    const { id, source, file } = job;
    await save({ schema: jobSchema, id, source, state, ...(file ? { file } : {}) });
    if (cancelIntent === id) cancelIntent = undefined;
    if (invalidSource === id) invalidSource = undefined;
    releaseFile();
  }

  async function stopSource(job: Job, state: JobState): Promise<void> {
    const source = boundSource(job.source);
    if (source) void platform.tellSource(source, { kind: 'stop', id: job.id }).catch(() => {});
    await finish(state, job);
  }

  async function reconcile(orphan = false): Promise<void> {
    const job = current;
    if (job?.state.stage !== 'downloading') return;
    const state = job.state;
    const item = await platform.findDownload(state.browserId === undefined ? { url: state.url } : { id: state.browserId });
    if (!item || item.url !== state.url) {
      if (orphan || (state.browserId !== undefined && launch !== job.id)) {
        await finish({ stage: 'failed', error: 'download' }, job);
      }
      return;
    }
    if (item.state === 'complete') {
      const file = job.file;
      const actual = item.filename?.split(/[\\/]/).at(-1);
      if (file && actual && safeFilename(actual)) job.file = { ...file, name: actual };
      const warnings = job.file?.warnings;
      await finish({
        stage: warnings && Object.values(warnings).some(count => count > 0) ? 'warnings' : 'completed',
      }, job);
    } else if (item.state === 'interrupted') {
      await finish(item.error === 'USER_CANCELED' ? { stage: 'cancelled' }
        : { stage: 'failed', error: 'download' }, job);
    } else if (state.browserId === undefined) {
      await save({ ...job, state: { ...state, browserId: item.id } });
    }
  }

  async function restore(): Promise<void> {
    const job = current;
    if (!job || !active(job.state)) {
      releaseFile();
    } else if (job.state.stage === 'downloading') {
      await reconcile(true);
      if (current?.state.stage === 'downloading' && current.state.cancelling) await cancelBrowser(current);
    } else {
      const error = await probe(job);
      if (error) await stopSource(job, { stage: 'failed', error });
    }
  }

  async function start(data: Record<string, unknown>) {
    if (current && active(current.state)) return rejected('busy');
    const options = optionsFrom(data.options);
    if (!options) return rejected('options');
    if (!whole(data.tabId)) return rejected('unsupported');
    const tab = await platform.tab(data.tabId).catch(() => undefined);
    const chat = savedChat(tab?.url);
    if (!chat || !tab?.active || tab.discarded ||
        (tab.pendingUrl !== undefined && savedChat(tab.pendingUrl)?.url !== chat.url)) {
      return rejected('unsupported');
    }
    const job: Job = {
      schema: jobSchema, id: platform.newId(), source: { tabId: data.tabId, url: chat.url }, state: { stage: 'validating' },
    };
    await save(job);
    try {
      await platform.remember(options);
      const documentId = await platform.inject(job.source.tabId);
      const source = { ...job.source, documentId };
      const bound = { ...job, source };
      await save(bound);
      if (invalidSource === job.id) throw new ExportError('changed');
      if (cancelIntent === job.id) {
        await stopSource(bound, { stage: 'cancelled' });
        return ok;
      }
      const reply = object(await platform.tellSource(source, {
        kind: 'start', id: job.id, url: source.url, options,
      }));
      if (reply?.ok !== true) throw new ExportError('changed');
    } catch (error) {
      if (current?.id === job.id) await stopSource(current, {
        stage: 'failed', error: failureCode(error, 'interrupted'),
      });
    }
    return ok;
  }

  async function cancelBrowser(job: Job): Promise<void> {
    if (job.state.stage !== 'downloading') return;
    const state = job.state;
    if (state.browserId === undefined) return;
    let rejectedByChrome = false;
    try {
      await platform.cancelDownload(state.browserId);
    } catch {
      rejectedByChrome = true;
    }
    await reconcile();
    if (rejectedByChrome && current?.id === job.id && current.state.stage === 'downloading') {
      const { cancelling: _, ...pending } = current.state;
      await save({ ...current, state: pending });
      cancelIntent = undefined;
    }
  }

  async function cancel(job: Job): Promise<void> {
    if (!active(job.state)) return;
    if (job.state.stage !== 'downloading') {
      await stopSource(job, { stage: 'cancelled' });
      return;
    }
    const cancelling: Job = { ...job, state: { ...job.state, cancelling: true } };
    await save(cancelling);
    await cancelBrowser(cancelling);
  }

  async function launchResult(id: string, browserId?: number): Promise<void> {
    if (launch === id) launch = undefined;
    const job = current;
    if (job?.id !== id || job.state.stage !== 'downloading') return;
    if (browserId === undefined) {
      // A fast onCreated can persist the ID even if the initiating callback fails.
      if (job.state.browserId !== undefined) await reconcile(true);
      else await finish(job.state.cancelling
        ? { stage: 'cancelled' } : { stage: 'failed', error: 'download' }, job);
      return;
    }
    const started: Job = { ...job, state: { ...job.state, browserId } };
    await save(started);
    if (started.state.stage === 'downloading' && started.state.cancelling) await cancelBrowser(started);
    else await reconcile();
  }

  async function beginDownload(job: Job) {
    if (job.state.stage !== 'formatting' || !job.file) return rejected('file');
    const url = await platform.fileUrl(job.id);
    if (!url?.startsWith('blob:chrome-extension://' + platform.extensionId + '/')) return rejected('file');
    const error = await probe(job);
    if (error) {
      await stopSource(job, { stage: 'failed', error });
      return rejected(error);
    }
    await save({ ...job, state: { stage: 'downloading', url } });
    if (cancelIntent === job.id || invalidSource === job.id) {
      await stopSource(job, cancelIntent === job.id ? { stage: 'cancelled' } : { stage: 'failed', error: 'changed' });
      return rejected('interrupted');
    }
    launch = job.id;
    void platform.download(url, job.file.name).then(
      id => enqueue(() => launchResult(job.id, id)),
      () => enqueue(() => launchResult(job.id)),
    ).catch(() => {});
    return ok;
  }

  function message(value: unknown, sender: chrome.runtime.MessageSender): Promise<unknown> | undefined {
    const data = object(value);
    if (data?.target !== 'worker' || sender.id !== platform.extensionId) return;
    const popup = !sender.tab && sender.url === platform.popupUrl;
    if (popup) {
      if (data.kind === 'cancel' && jobId(data.id) && current?.id === data.id && active(current.state)) {
        cancelIntent = data.id;
      }
      return enqueue(async () => {
        if (data.kind === 'status') {
          await reconcile();
          return ok;
        }
        if (data.kind === 'start') return start(data);
        const job = current;
        if (!job || data.id !== job.id) return rejected('interrupted');
        if (data.kind === 'cancel') {
          await cancel(job);
          return ok;
        }
        if (data.kind === 'dismiss' && !active(job.state)) {
          await save();
          return ok;
        }
        return rejected('options');
      });
    }
    if (!sender.tab || !jobId(data.id)) return;
    const handleSourceMessage = () => enqueue(async () => {
      const job = current;
      const source = boundSource(job?.source);
      if (!job || job.id !== data.id || !source || !sameSource(source, sender, data.url) ||
          !active(job.state) || job.state.stage === 'downloading') return rejected('interrupted');
      if (cancelIntent === job.id || invalidSource === job.id) return rejected('interrupted');

      if (data.kind === 'progress') {
        const progress = progressFrom(data.progress);
        if (!progress || !acceptedStages[job.state.stage]?.includes(progress.stage)) return rejected('options');
        if ((job.state.stage === 'retrieving' && progress.stage === 'retrieving' &&
            (progress.pages < job.state.pages || progress.records < job.state.records)) ||
            (job.state.stage === 'files' && (progress.stage === 'files'
            ? progress.done < job.state.done || progress.total !== job.state.total
            : job.state.done !== job.state.total))) return rejected('options');
        await save({ ...job, state: progress });
        return ok;
      }
      if (data.kind === 'failed' && errorCode(data.error)) {
        await finish({ stage: 'failed', error: data.error }, job);
        return ok;
      }
      if (data.kind === 'prepare' && job.state.stage === 'formatting' && !job.file) {
        const file = fileFrom(data.file);
        if (!file) return rejected('file');
        try {
          await platform.openFile(job.id, source, file.size);
          if (cancelIntent === job.id || invalidSource === job.id) return rejected('interrupted');
          await save({ ...job, file });
        } catch {
          await finish({ stage: 'failed', error: 'file' }, job);
          return rejected('file');
        }
        return ok;
      }
      if (data.kind === 'commit') {
        try {
          return await beginDownload(job);
        } catch {
          await finish({ stage: 'failed', error: 'file' }, job);
          return rejected('file');
        }
      }
      return rejected('options');
    });
    return data.kind === 'prepare' && closingFile ? closingFile.then(handleSourceMessage) : handleSourceMessage();
  }

  function sourceChanged(tabId: number, url?: string): Promise<void> {
    const observed = current;
    const chatUrl = savedChat(url)?.url;
    function affects(job?: Job): job is Job {
      return job?.source.tabId === tabId && active(job.state) &&
        job.state.stage !== 'downloading' && job.source.url !== chatUrl;
    }
    if (affects(observed)) invalidSource = observed.id;
    else if (observed || initialized) return Promise.resolve();

    return enqueue(async () => {
      // A cold event belongs to the restored job, even if a start was queued ahead of it.
      if (affects(current) && current.id === (observed?.id ?? restoredId)) {
        await stopSource(current, { stage: 'failed', error: 'changed' });
      }
    });
  }

  function downloadChanged(id: number, url?: string): Promise<void> {
    return enqueue(async () => {
      const state = current?.state;
      if (state?.stage === 'downloading' &&
          (state.browserId === id || (state.browserId === undefined && (url === undefined || url === state.url)))) {
        await reconcile();
        const job = current;
        if (job?.state.stage === 'downloading' && job.state.cancelling) await cancelBrowser(job);
      }
    });
  }

  return { message, sourceChanged, downloadChanged };
}
