// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { exportConversation } from '../export/pipeline.ts';
import {
  errorCode, ExportError, failureCode, object, optionsFrom, savedChat, type Chat, type Options,
} from '../shared/model.ts';
import { fromCoordinator, jobId, type Progress } from '../shared/protocol.ts';

interface RunningJob {
  id: string;
  chat: Chat;
  controller: AbortController;
  account: string | null;
  search: string;
}

function readAccount(): string | null {
  const raw = document.cookie.split(';').map(item => item.trim()).find(item => item.startsWith('_account='));
  if (!raw) return null;
  try {
    const account = decodeURIComponent(raw.slice('_account='.length));
    return /^[a-zA-Z0-9-]+$/.test(account) ? account : null;
  } catch {
    return null;
  }
}

function checkSource(job: RunningJob): void {
  job.controller.signal.throwIfAborted();
  if (savedChat(location.href)?.url !== job.chat.url || location.search !== job.search) {
    throw new ExportError('changed');
  }
  if (readAccount() !== job.account) throw new ExportError('modified');
}

async function requireReply(target: 'worker' | 'file', job: RunningJob, payload: object): Promise<void> {
  let response: Record<string, unknown> | undefined;
  try {
    response = object(await chrome.runtime.sendMessage({ target, id: job.id, url: job.chat.url, ...payload }));
  } catch {
    throw new ExportError(target === 'file' ? 'file' : 'interrupted');
  }
  if (response?.ok !== true) {
    throw new ExportError(errorCode(response?.error) ? response.error : target === 'file' ? 'file' : 'interrupted');
  }
}

function listen(): void {
  let running: RunningJob | undefined;

  async function run(job: RunningJob, options: Options): Promise<void> {
    const { controller, chat, id } = job;
    const { signal } = controller;
    const invalidate = () => controller.abort(new ExportError('changed'));
    const navigate = (event: NavigateEvent) => {
      if (!event.destination.sameDocument || savedChat(event.destination.url)?.url !== chat.url ||
          new URL(event.destination.url).search !== job.search) invalidate();
    };
    window.addEventListener('pagehide', invalidate, { once: true });
    window.navigation?.addEventListener('navigate', navigate);
    let reports: Promise<void> = Promise.resolve();
    function report(progress: Progress) {
      reports = reports.then(async () => {
        checkSource(job);
        await requireReply('worker', job, { kind: 'progress', progress });
      }).catch(error => controller.abort(error));
    }
    try {
      const { info, blob } = await exportConversation({
        chat, options, signal, checkSource: () => checkSource(job), readAccount, report, htmlWindow: window,
      });
      await reports;
      checkSource(job);
      await requireReply('worker', job, { kind: 'prepare', file: info });
      checkSource(job);
      await requireReply('file', job, { kind: 'store', blob });
      checkSource(job);
      await requireReply('worker', job, { kind: 'commit' });
    } catch (cause) {
      controller.abort(cause);
      // A navigation failure still belongs to the route bound at start.
      await requireReply('worker', job, { kind: 'failed', error: failureCode(cause, 'file') }).catch(() => {});
    } finally {
      window.removeEventListener('pagehide', invalidate);
      window.navigation?.removeEventListener('navigate', navigate);
      if (running?.id === id) running = undefined;
    }
  }

  chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
    const data = object(message);
    if (data?.target !== 'source' || !fromCoordinator(chrome.runtime.id, sender) || !jobId(data.id)) return;
    if (data.kind === 'stop' && running?.id === data.id) {
      running.controller.abort(new ExportError('interrupted'));
      // A cancelled pipeline cannot publish. A new job need not wait for its cleanup.
      running = undefined;
      respond({ ok: true });
    } else if (data.kind === 'probe') {
      if (running?.id !== data.id || running.chat.url !== data.url) {
        respond({ running: false, error: 'interrupted' });
      } else {
        try {
          checkSource(running);
          respond({ running: true });
        } catch (cause) {
          respond({ running: false, error: failureCode(cause, 'changed') });
        }
      }
    } else if (data.kind === 'start') {
      const chat = savedChat(location.href);
      const options = optionsFrom(data.options);
      if (running || !chat || chat.url !== data.url || !options) {
        respond({ ok: false });
      } else {
        running = {
          id: data.id, chat, controller: new AbortController(), account: readAccount(), search: location.search,
        };
        respond({ ok: true });
        void run(running, options);
      }
    }
  });
}

// A second toolbar export in the same document reuses its isolated listener.
const listenerKey = Symbol.for('chatExporter.sourceListener');
if (!Object.hasOwn(globalThis, listenerKey)) {
  Object.defineProperty(globalThis, listenerKey, { value: true });
  listen();
}
