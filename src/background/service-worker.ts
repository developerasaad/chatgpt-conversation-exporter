// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { createCoordinator, type CoordinatorPlatform } from './controller.ts';
import { object, text } from '../shared/model.ts';
import { downloadPage, jobKey, popupPage, preferencesKey } from '../shared/protocol.ts';

const filePageUrl = chrome.runtime.getURL(downloadPage);

async function fileDocumentExists(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT], documentUrls: [filePageUrl],
  });
  return contexts.length > 0;
}

async function closeFile(): Promise<void> {
  // Closing the owning document releases its Blob URL without a message round trip.
  if (await fileDocumentExists()) await chrome.offscreen.closeDocument();
}

const platform: CoordinatorPlatform = {
  extensionId: chrome.runtime.id,
  popupUrl: chrome.runtime.getURL(popupPage),
  load: async () => (await chrome.storage.session.get(jobKey)).exportJob,
  save: job => job ? chrome.storage.session.set({ [jobKey]: job }) : chrome.storage.session.remove(jobKey),
  remember: options => chrome.storage.local.set({ [preferencesKey]: options }),
  tab: id => chrome.tabs.get(id),
  async inject(tabId) {
    const [main] = await chrome.scripting.executeScript({
      target: { tabId }, world: 'ISOLATED', files: ['content/entry.js'],
    });
    if (!main || main.frameId !== 0 || !main.documentId) throw new Error('Source document unavailable');
    return main.documentId;
  },
  tellSource: (source, message) => chrome.tabs.sendMessage(source.tabId, {
    target: 'source', ...message,
  }, { documentId: source.documentId }),
  async openFile(id, source, size) {
    // A suspended worker can leave a document behind before persisting the handoff.
    await closeFile();
    await chrome.offscreen.createDocument({
      url: downloadPage,
      reasons: [chrome.offscreen.Reason.BLOBS],
      justification: 'Hold the completed export as a Blob until Chrome finishes its download.',
    });
    const response = object(await chrome.runtime.sendMessage({ target: 'file', kind: 'arm', id, source, size }));
    if (response?.ok !== true) throw new Error('File handoff unavailable');
  },
  async fileUrl(id) {
    if (!await fileDocumentExists()) return;
    const response = object(await chrome.runtime.sendMessage({ target: 'file', kind: 'lookup', id }));
    return text(response?.url);
  },
  closeFile,
  download: (url, filename) => chrome.downloads.download({ url, filename, conflictAction: 'uniquify' }),
  async findDownload(query) {
    const items = await chrome.downloads.search(query);
    return items.find(item => item.byExtensionId === chrome.runtime.id ||
      ('id' in query && item.id === query.id && item.byExtensionId === undefined));
  },
  cancelDownload: id => chrome.downloads.cancel(id),
  newId: () => crypto.randomUUID(),
};

const coordinator = createCoordinator(platform);

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  const response = coordinator.message(message, sender);
  if (!response) return;
  void response.then(respond, () => respond({ ok: false, error: 'interrupted' }));
  return true;
});

chrome.tabs.onRemoved.addListener(tabId => { void coordinator.sourceChanged(tabId).catch(() => {}); });
chrome.tabs.onReplaced.addListener((_newId, oldId) => { void coordinator.sourceChanged(oldId).catch(() => {}); });
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading' || change.discarded) {
    void coordinator.sourceChanged(tabId).catch(() => {});
  } else if (change.url !== undefined) {
    void coordinator.sourceChanged(tabId, change.url).catch(() => {});
  }
});
chrome.downloads.onCreated.addListener(item => {
  if (item.byExtensionId === chrome.runtime.id) void coordinator.downloadChanged(item.id, item.url).catch(() => {});
});
chrome.downloads.onChanged.addListener(delta => {
  if (delta.state || delta.error || delta.filename) void coordinator.downloadChanged(delta.id).catch(() => {});
});
chrome.downloads.onErased.addListener(id => { void coordinator.downloadChanged(id).catch(() => {}); });
