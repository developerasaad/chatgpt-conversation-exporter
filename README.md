# ChatGPT Conversation Exporter

Continue long ChatGPT conversations without losing context.

Long research and technical conversations accumulate requirements, decisions, corrections, and implementation details. A fresh AI session can lose those details. Summaries help you get oriented, but they can miss an earlier constraint or misread a decision that changed over time.

ChatGPT Conversation Exporter retrieves the actual saved conversation through ChatGPT's structured history, independently of the messages currently rendered. It creates a portable transcript that you can consult as work continues in a new session.

## Features

- Export the entire active branch, the last 10, 20, or 50 exchanges, or a custom number. Choose TXT, Markdown, JSON, or HTML.
- Keep the conversation's order, code, tables, math, and links. The exporter filters internal reasoning, tool execution records, and unrelated model metadata. Retrieval works independently of the page's DOM and scroll position.
- Choose **Attachments**, **Created**, and **Web** independently. Attachments covers original user uploads. Created covers generated or edited images and accessible assistant downloads such as documents, spreadsheets, source files, and archives. Web covers displayed external images. All three start unchecked. The upgrade preserves saved Attachments and Web choices and starts Created unchecked.
- When files are saved, a ZIP puts the transcript at its root and the originals under `files/attachments/`, `files/created/`, and `files/web/` as applicable. When zero files are saved, the transcript downloads directly.
- Run the export locally in a compact popup using your existing ChatGPT session. The extension requires no additional account, API key, or processing server.

## Install

Use desktop Chrome 148 or newer.

1. Download and extract the extension ZIP from the [latest release](https://github.com/developerasaad/chatgpt-conversation-exporter/releases/latest).
2. Open `chrome://extensions`, enable **Developer mode**, and select **Load unpacked**. Choose the folder that contains `manifest.json`.
3. Open a saved conversation at `chatgpt.com` and select **Chat Exporter** from the extensions menu.

## Continue in a fresh session

Export the conversation and attach the transcript to a new AI session. Select **Copy restoration prompt** after the download finishes, paste it into the new session, and submit it with the attachment.

For a ZIP export, extract the archive if the AI platform cannot read it directly. Attach the transcript and relevant accompanying files. Keep the extracted folders together when opening the transcript so its relative file links resolve.

JSON schema 3 includes ordered text, file, and omission or unavailability parts. Saved files have a category (`attachments`, `created`, or `web`), display name, relative path, image or link presentation, and media type when known.

## Development and verification

Use Node.js 26.15.1 to match the release workflow.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run package
```

Load `dist/` for local testing. Packaging builds and checks the extension ZIP in `release/`. The maintainer uses the manually dispatched **Build and release** workflow and verifies the exact candidate commit before publication.

The maintainer manually verified v1.0.1 in desktop Chrome using real ChatGPT conversations. Created downloads in v1.0.2 use a native file ID when the saved reply ties it to a visible download link, or a supported sandbox path. Live export verification of these paths is pending. ChatGPT can deny access or expire files, and outputs without a verified reference appear as unavailable. Web exports may use an available rendition or preview. Binary transfers use a 120-second inactivity limit and a five-minute overall limit per delivery URL. Each file is capped at 64 MiB, with provisional 256 MiB limits on the combined export and final download.

## Licensing and contributions

Official builds are source-available and free to use under the [project license](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Contributor License Agreement](CLA.md).

Technical references include [brianjlacy/export-chatgpt](https://github.com/brianjlacy/export-chatgpt) (MIT), [pionxzh/chatgpt-exporter](https://github.com/pionxzh/chatgpt-exporter) (MIT), and [knu/chatgpt2obsidian](https://github.com/knu/chatgpt2obsidian) (BSD-2-Clause). Distributed builds include `THIRD_PARTY_LICENSES.txt`.
