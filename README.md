# ChatGPT Conversation Exporter

Export the active branch of the saved ChatGPT conversation open in your Chrome tab. The extension retrieves structured history before selecting the requested range.

This build is for V1 manual verification. Desktop Chrome 148 or newer is the target.

## Install in desktop Chrome

1. Use desktop Chrome 148 or newer. The extension uses Chrome's structured-clone messaging for the completed file. [Chrome platform documentation](https://developer.chrome.com/blog/structured-clone-messaging)
2. Use the generated `dist/` directory, or extract `release/chatgpt-conversation-exporter-1.0.0.zip` to a folder of your choice.
3. Open `chrome://extensions`, turn on **Developer mode**, and select **Load unpacked**.
4. Choose the folder that directly contains `manifest.json`. Open a saved chat at `chatgpt.com` and select **Chat Exporter** from Chrome's extensions menu.

## Use

Let any response finish before exporting. Choose **TXT**, **MD**, **JSON**, or **HTML** and select the entire conversation, the last 10, 20, or 50 exchanges, or a custom positive whole number. An exchange consists of a user message and any subsequent assistant replies before the next user message. An unanswered user message counts. Leading assistant messages appear in the entire-conversation export.

**Include images** is off by default. It covers uploads, completed ChatGPT image generations or edits, and visible inline or gallery images referenced in the selected messages. The exporter preserves the available original bytes, keeps captions and public source references where present, and deduplicates files while retaining repeated occurrences in context.

An omitted or inaccessible image gets a marker in the document. If a referenced original is unavailable, the exporter can save the verified displayed preview or available rendition with a warning. Images with a verified message association but no exact inline position appear at the message boundary with a placement warning.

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

- Processing runs locally in Chrome. First-party requests in the selected tab use your existing ChatGPT sign-in. The tab hands off the completed file as a Blob.
- When image inclusion is enabled, eligible references can be fetched from public HTTPS sources. Public requests omit cookies, account headers, authorization and the referrer, require a public address space, and reject redirects. Chrome's cross-origin restrictions still apply. Image delivery credentials stay in the tab, and image source references in the document omit signed query strings. [Chrome content-script networking](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)
- Chrome local storage holds the last valid export preferences. Chrome session storage holds the active job and its status or result until dismissal, another export, or browser exit. Only the downloaded file contains the transcript. The extension uses `activeTab`, `scripting`, `storage`, `downloads`, and `offscreen`.
- The ChatGPT service endpoints are undocumented. Changes to responses or permissions can stop retrieval. The extension checks the source document and account, compares observable branch and update fields, and rechecks the latest records before handoff. Edits outside those observations can escape detection.
- The user verified uploaded-image retrieval on the previous implementation. Generated-image discovery now covers saved tool and assistant result representations, including confirmed image-only commentary results. Referenced image discovery covers Markdown image syntax and recognized message-linked image metadata, including displayed, resolved gallery widgets. Live verification of both paths is pending. ChatGPT response variants with unavailable locators or blocked delivery produce image warnings.
- Supported raster formats are PNG, JPEG, GIF, WebP, AVIF, and BMP. The saved bytes reflect the available stored image or referenced rendition.
- Binary image requests time out after 120 seconds without headers or body bytes. Each image URL has a five-minute budget for its attempts and backoff. Confirmed access denials stop retries for that URL. If Fetch rejects a public request before response headers, the exporter moves on to the next verified source or marks the image unavailable.
- The provisional caps are 64 MiB per image and 256 MiB each for the combined uncompressed document and images and the final file. Chrome can reach its available memory or messaging limits sooner. A smaller range or turning off images reduces output size, while complete history is still retrieved for range selection.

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

The Node tests cover structured retrieval and fallback, active branches, ranges, document fidelity and sanitization, image discovery and delivery, ZIP contents, and popup restoration and download coordination through test doubles. The original console exporter is at `reference/chatgpt-backend-full-v2.2.txt`. The implementation specification is `Plan.txt`.

## Manual verification status

Desktop Chrome is the target. Installation and authenticated browser behavior are pending manual verification.

- [ ] Load the unpacked extension. Check a saved chat, a temporary chat, a signed-out session, and an unrelated page.
- [ ] Export a short chat and a long paginated chat. Compare chronological text and eligible message boundaries with the reference exporter. Confirm edited and regenerated branches, unanswered messages, and all range settings.
- [ ] Open all four formats. Check code, tables, equations, links, Unicode, and RTL text.
- [ ] Export uploaded, generated or edited, and referenced inline, stock and gallery images from real saved chats. Check image-only messages, edited branches, historical and mixed-category images, relative paths, contextual placement, captions, byte fidelity, and preview warnings. Cover disabled images, selected-only fetches, cross-origin blocks, and all-missing direct downloads.
- [ ] Confirm actual download completion, popup reopen, single-job behavior, worker suspension and recovery, and the state after a Chrome restart.
- [ ] Exercise navigation, reload and source closure before handoff. Cancel during retrieval, image collection, packaging and download. Verify completion and cancellation races against Chrome's Downloads page.
- [ ] Check popup dimensions, header and action alignment from loading through configuration, progress, cancellation, warnings, error and completion. Reopen during an active job and check for a configuration flash. Switch between preset and custom ranges, and check focus, keyboard access and scrolling with a long filename and a constrained viewport.
- [ ] Measure responsiveness, download size, and practical memory limits with representative long conversations and multi-image ZIPs.

## Platform references

- [Chrome content-script network requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)
- [Chrome offscreen documents](https://developer.chrome.com/docs/extensions/reference/api/offscreen/)
- [Observed ChatGPT conversation file responses](https://github.com/brianjlacy/export-chatgpt/blob/main/_docs/PROJECTS_FILES_RESEARCH.md)

- [Sanitized saved generated-image conversation](https://github.com/pionxzh/chatgpt-exporter/blob/master/tests/fixtures/image-generation.json)
- [Sanitized saved interactive gallery conversation](https://github.com/pionxzh/chatgpt-exporter/blob/master/tests/fixtures/interactive-image-groups.json)
- [Observed gallery and inline reference field shapes](https://github.com/knu/chatgpt2obsidian/blob/main/chatgpt2obsidian)
