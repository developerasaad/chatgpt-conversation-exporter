# ChatGPT Conversation Exporter

Export the active branch of the saved ChatGPT conversation open in your Chrome tab. The extension retrieves structured history before selecting the requested range.

Requires desktop Chrome 148 or newer.

## Install in desktop Chrome

1. Use desktop Chrome 148 or newer. The extension uses Chrome's structured-clone messaging for the completed file. [Chrome platform documentation](https://developer.chrome.com/blog/structured-clone-messaging)
2. Download the extension ZIP from the [latest GitHub release](https://github.com/developerasaad/chatgpt-conversation-exporter/releases/latest) and extract it to a folder of your choice. If building from source, use the generated `dist/` directory instead.
3. Open `chrome://extensions`, turn on **Developer mode**, and select **Load unpacked**.
4. Choose the folder that directly contains `manifest.json`. Open a saved chat at `chatgpt.com` and select **Chat Exporter** from Chrome's extensions menu.

## Use

Let any response finish before exporting. Choose **TXT**, **MD**, **JSON**, or **HTML** and select the entire conversation, the last 10, 20, or 50 exchanges, or a custom positive whole number. An exchange consists of a user message and any subsequent assistant replies before the next user message. An unanswered user message counts. Leading assistant messages appear in the entire-conversation export.

Under **Include files**, select any combination of **Attachments** (user uploads), **Generated** (ChatGPT-generated or edited images), and **Web** (displayed inline and gallery images). All three start unchecked. The extension remembers your choices when you start an export. If you have saved image preferences from an earlier build, Generated and Web retain their previous values and Attachments starts unchecked.

File collection is limited to enabled categories and selected exchanges. Unchecked files get omission markers. Inaccessible selected files get named unavailability markers where a filename is known, and the download can finish with warnings. Captions and public image provenance stay in context. If an original Web image is unavailable, a verified full rendition or displayed preview can be saved with a warning.

When at least one file is saved, the extension downloads a ZIP with one conversation document at the root. The ZIP contains only the applicable directories under `files/attachments/`, `files/generated/`, and `files/web/`. Extract the entire archive before opening the document so its relative references resolve. If no files are saved, the document downloads directly. A limited range appends the requested count to the title, for example `Example-last-20.md`. Chrome uses its configured save location and handles filename collisions.

The popup can be closed and reopened while an export runs. Keep the source tab on the same saved chat until the download starts. **Cancel** stops an active export or asks Chrome to cancel an in-progress download. The outcome reflects Chrome's final download state.

## Formats

| Format | Output |
| --- | --- |
| TXT | Plain text with role labels, readable Markdown content, link destinations, code and math source |
| Markdown | Original message Markdown with role headings and relative file links and raster images |
| JSON | UTF-8 structured transcript with ordered parts and a versioned schema |
| HTML | Static transcript with sanitized formatting, local raster images, downloadable file links, and original math notation |

### JSON schema

The top-level object has `schemaVersion: 2`, `title`, and `exchanges`. An exchange contains `user` and `assistants`. The `user` value is a message or `null` for a leading assistant prelude. The `assistants` array can be empty. Each message has a `role` of `user` or `assistant` and a `parts` array in source order.

```json
{
  "schemaVersion": 2,
  "title": "Example",
  "exchanges": [
    {
      "user": {
        "role": "user",
        "parts": [
          { "type": "text", "text": "What does this paper say?" },
          {
            "type": "file",
            "category": "attachments",
            "name": "Research Paper.pdf",
            "path": "files/attachments/Research Paper.pdf",
            "mediaType": "application/pdf",
            "presentation": "link"
          }
        ]
      },
      "assistants": [
        {
          "role": "assistant",
          "parts": [
            { "type": "text", "text": "Here is the illustration." },
            {
              "type": "file",
              "category": "generated",
              "name": "Image",
              "path": "files/generated/image-001.png",
              "mediaType": "image/png",
              "presentation": "image"
            }
          ]
        }
      ]
    }
  ]
}
```

A text part has `text`. Schema 2 replaces the previous image part with a `file` part. It has a `category` of `attachments`, `generated`, or `web`, a display `name`, a literal relative `path`, and a `presentation` of `image` or `link`. `mediaType` is present when reliably known. Markdown and HTML links encode the same path for use as a URL. A marker has a `reason` of `omitted`, `unavailable`, or `unsupported` and may include a `description`.

## Privacy and limits

- Processing runs locally in Chrome. First-party requests in the selected tab use your existing ChatGPT sign-in. The tab hands off the completed file as a Blob.
- When **Web** is selected, eligible sources can be fetched over public HTTPS. Public requests omit cookies, account headers, authorization and the referrer, require a public address space, and reject redirects. Chrome's cross-origin restrictions still apply. Image delivery credentials stay in the tab, and image source references in the document omit signed query strings. [Chrome content-script networking](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)
- Chrome local storage holds the last valid export preferences. Chrome session storage holds the active job and its status or result until dismissal, another export, or browser exit. Only the downloaded file contains the transcript. The extension uses `activeTab`, `scripting`, `storage`, `downloads`, and `offscreen`.
- The ChatGPT service endpoints are undocumented. Changes to responses or permissions can stop retrieval. The extension checks the source document and account, compares observable branch and update fields, and rechecks the latest records before handoff. Edits outside those observations can escape detection.
- Attachments are limited to files associated with visible user messages. The candidate attempts original stored bytes through the existing conversation file-ID lookup and signed delivery route. The route is established for images. Ordinary attachment compatibility still needs authenticated browser verification. Historical, deleted, denied, and unrecognized delivery variants can be unavailable.
- Inline raster support covers validated PNG, JPEG, GIF, WebP, AVIF, and BMP. Other authentic user attachments, including active types such as SVG or HTML, are saved as ordinary links. Generated and Web collection requires recognizable safe raster bytes.
- Binary requests allow 120 seconds of inactivity and a five-minute total budget per delivery URL, including retries. Confirmed access denials stop retries. A public request rejected before headers advances to the next verified image rendition or is marked unavailable.
- The provisional caps are 64 MiB per file, 256 MiB for the combined uncompressed document and files, and 256 MiB for the final output. Chrome can reach memory or messaging limits sooner. Selecting a smaller range or fewer file categories reduces output size. History is still retrieved in full before range selection.

## Build and test

Use Node.js 22.22.2+, 24.15.0+, or 26+. The build and tests were run on Node.js 26.15.1.

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run package
```

`build` writes the unpacked extension to `dist/`. `package` runs the build and verifies the version, runtime files, references and ZIP contents before writing the versioned archive to `release/`. Both include `LICENSE` and `THIRD_PARTY_LICENSES.txt`.

The Node tests cover structured retrieval and fallback, active branches, ranges, document fidelity and sanitization, all eight file selections, native binary validation, safe archive names, both kinds of ZIP, and popup and download coordination. See the [original console exporter](reference/chatgpt-backend-full-v2.2.txt) and the [implementation specification](Plan.txt).

## Build a candidate and publish

1. When a version changes, commit the same three-component version in `src/manifest.json`, `package.json`, and both root version declarations in `package-lock.json`.
2. On GitHub, open **Actions → Build and release → Run workflow**. Select `main` and leave **Publish release** unchecked. Download the successful run's artifact and record the full candidate SHA from the run summary.
3. Open the Actions artifact to get the extension ZIP. Extract it, load the folder containing `manifest.json`, and verify that candidate in Chrome using the manual verification checklist in [Plan.txt](Plan.txt).
4. After the first-party terms are adopted and the exact commit passes manual verification, the maintainer can run the workflow from `main` again with **Publish release** checked and the verified full SHA entered. If `main` advanced, build and verify the new candidate before publishing.

Publication uses the ZIP validated in that run and creates a release titled `ChatGPT Conversation Exporter v<version>`. An existing remote tag or release, including a draft, blocks publication. Choose a new version for a new release. If an interrupted run left a tag or draft, the owner should inspect it before deciding how to proceed.

## License and contributions

The repository is public and source-available. Asaad Khan adopted the first-party license on December 24, 2026. It permits free use of official unmodified builds, including for commercial work. The terms exclude exported content and preserve third-party licenses, GitHub platform rights, and prior valid grants. [License](LICENSE) · [GitHub Terms of Service](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#d-user-generated-content)

Contributions require the owner's authorization and affirmative acceptance of the contributor agreement. [CLA](CLA.md) · [Contribution procedure](CONTRIBUTING.md)

The one-time migration added the adopted license and copyright notices retrospectively to eligible historical revisions, which changed their commit IDs. Older clones retain their original history. The effective date and all previously granted rights still apply.

## Browser verification

The maintainer tested the previous image exporter in desktop Chrome. For this candidate, first verify authenticated retrieval of real PDF, TXT, DOCX, XLSX, and ZIP attachments. Confirm the saved message metadata and authorized delivery response, then compare the downloaded files with the original available bytes by SHA-256. Run the remaining checks in [Plan.txt](Plan.txt) on the exact candidate before publishing.

## Platform references

- [Chrome content-script network requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests)
- [Chrome offscreen documents](https://developer.chrome.com/docs/extensions/reference/api/offscreen/)
- brianjlacy/export-chatgpt (MIT). [Observed ChatGPT conversation file responses](https://github.com/brianjlacy/export-chatgpt/blob/main/_docs/PROJECTS_FILES_RESEARCH.md)
- pionxzh/chatgpt-exporter (MIT). [Sanitized generated-image example](https://github.com/pionxzh/chatgpt-exporter/blob/master/tests/fixtures/image-generation.json), [sanitized gallery example](https://github.com/pionxzh/chatgpt-exporter/blob/master/tests/fixtures/interactive-image-groups.json)
- knu/chatgpt2obsidian (BSD-2-Clause). [Observed gallery and inline reference field shapes](https://github.com/knu/chatgpt2obsidian/blob/main/chatgpt2obsidian)
