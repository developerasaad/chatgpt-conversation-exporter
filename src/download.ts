// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { createFileHost } from './file-host.ts';

const host = createFileHost(chrome.runtime.id,
  blob => URL.createObjectURL(blob), url => URL.revokeObjectURL(url));
chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  const response = host.receive(message, sender);
  if (response) respond(response);
});
window.addEventListener('pagehide', host.release, { once: true });
