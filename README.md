# ChatGPT Conversation Exporter

Export the active branch of the saved ChatGPT conversation open in your Chrome tab. The extension retrieves structured history before selecting the requested range.

## Install in desktop Chrome

1. Use desktop Chrome 148 or newer. The extension uses Chrome's structured-clone messaging for the completed file. [Chrome platform documentation](https://developer.chrome.com/blog/structured-clone-messaging)
2. Use the generated `dist/` directory, or extract `release/chatgpt-conversation-exporter-1.0.0.zip` to a folder of your choice.
3. Open `chrome://extensions`, turn on **Developer mode**, and select **Load unpacked**.
4. Choose the folder that directly contains `manifest.json`. Open a saved chat at `chatgpt.com` and select **Chat Exporter** from Chrome's extensions menu.

## Use

Let any response finish before exporting. Choose **TXT**, **MD**, **JSON**, or **HTML** and select the entire conversation, the last 10, 20, or 50 exchanges, or a custom positive whole number. An exchange consists of a user message and any subsequent assistant replies before the next user message. An unanswered user message counts. Leading assistant messages appear in the entire-conversation export.

**Include images** is off by default. Enable it to save accessible uploaded and generated images from the selected range. The exporter saves their available bytes and places references at the corresponding points in the transcript. It records an omission or unavailability marker at the image position when applicable. Images associated at the message level appear at the message boundary with a placement warning.

A document downloads directly when no images were saved. Otherwise Chrome downloads a ZIP with the document at the root and its images under `images/`. Extract the whole ZIP before opening the document so its relative references resolve. The filename uses the conversation title and the requested count for a limited range, such as `Example-last-20.md`. Chrome handles collisions and its configured save location.

The popup can be closed and reopened while an export runs. Keep the source tab on the same saved chat until the download starts. **Cancel** stops an active export or asks Chrome to cancel an in-progress download. The outcome reflects Chrome's final download state.

## Formats

| Format | Output |
| --- | --- |
| TXT | Plain text with role labels, readable Markdown content, link destinations, code and math source |
| Markdown | Original message Markdown with role headings and relative image references |
| JSON | UTF-8 structured transcript with ordered parts and a versioned schema |
| HTML | Static transcript with sanitized formatting, local images, and original math notation |

### JSON schema

The top-level object has `schemaVersion: 1`, `title`, and `exchanges`. An exchange contains `user` and `assistants`. The `user` value is a message or `null` for a leading assistant prelude. The `assistants` array can be empty. Each message has a `role` of `user` or `assistant` and a `parts` array in source order.

```json
{
  "schemaVersion": 1,
  "title": "Example",
  "exchanges": [
    {
      "user": {
        "role": "user",
        "parts": [{ "type": "text", "text": "What is in this picture?" }]
      },
      "assistants": [
        {
          "role": "assistant",
          "parts": [
            { "type": "text", "text": "Here is the image." },
            { "type": "image", "path": "images/image-001.png" },
            { "type": "marker", "reason": "unavailable" }
          ]
        }
      ]
    }
  ]
}
```

A text part has `text`. An image part has a relative `path`. A marker has a `reason` of `omitted`, `unavailable`, or `unsupported` and may include a `description`.

## Privacy and limits

- Processing runs locally in Chrome. The selected tab makes first-party ChatGPT requests using your existing sign-in. Credentials and signed image URLs stay in that tab. The tab hands off the completed file as a Blob.
- Chrome local storage holds the last valid export preferences. Chrome session storage holds the active job and its status or result until dismissal, another export, or browser exit. Only the downloaded file contains the transcript. The extension uses `activeTab`, `scripting`, `storage`, `downloads`, and `offscreen`.
- The ChatGPT service endpoints are undocumented. Changes to responses or permissions can stop retrieval. The extension checks the source document and account, compares observable branch and update fields, and rechecks the latest records before handoff. Edits outside those observations can escape detection.
- Image support covers recognized conversation references with same-origin delivery and recognizable PNG, JPEG, GIF, WebP, AVIF, or BMP bytes. An image served only through a different delivery path or Library can be unavailable. Active formats such as SVG are excluded. The saved bytes reflect the available stored image.
- A single image request is limited to 64 MiB. The combined uncompressed document and image bytes and the final file are each limited to 256 MiB. A large file can hit Chrome's available memory or messaging limits sooner. A smaller range or images disabled reduces file size, while complete history is still retrieved for range selection.

## Build and test

Use Node.js 22.22.2+, 24.15.0+, or 26+. The build and tests were run on Node.js 26.15.1.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run package
```

`build` writes the unpacked extension to `dist/`. `package` rebuilds and writes the versioned ZIP to `release/`. The build includes the license notices for the bundled dependencies in `THIRD_PARTY_LICENSES.txt`.

The Node tests cover structured retrieval and fallback, branch reconstruction and consistency, range selection, all document formats, sanitizer behavior, image handling and ZIP integrity, and the Chrome lifecycle and download coordinator through test doubles. The original console exporter remains at `chatgpt-backend-full-v2.2.txt` and the specification remains at `Plan.txt`.

## Manual verification status

Desktop Chrome is the target. Installation and authenticated browser behavior are pending manual verification.

- [ ] Load the unpacked extension. Check a saved chat, a temporary chat, a signed-out session, and an unrelated page.
- [ ] Export a short chat and a long paginated chat. Compare chronological text and eligible message boundaries with the reference exporter. Confirm edited and regenerated branches, unanswered messages, and all range settings.
- [ ] Open all four formats. Check code, tables, equations, links, Unicode, and RTL text.
- [ ] Export real uploaded and generated images, including image-only and mixed messages. Check byte fidelity, relative paths, disabled images, all-missing direct downloads, and warnings.
- [ ] Confirm actual download completion, popup reopen, single-job behavior, worker suspension and recovery, and the state after a Chrome restart.
- [ ] Exercise navigation, reload and source closure before handoff. Cancel during retrieval, image collection, packaging and download. Verify completion and cancellation races against Chrome's Downloads page.
- [ ] Check keyboard focus, accessible status updates, progress display, and responsiveness and size with a representative long conversation and multi-image ZIP.

## Platform references

- [Chrome content-script network requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)
- [Chrome offscreen documents](https://developer.chrome.com/docs/extensions/reference/api/offscreen/)
- [Observed ChatGPT conversation file responses](https://github.com/brianjlacy/export-chatgpt/blob/main/_docs/PROJECTS_FILES_RESEARCH.md)
