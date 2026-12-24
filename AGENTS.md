# Repository Guidelines

## Project Structure

This project is a Chrome Manifest V3 extension. Read [README.md](README.md) for product behavior and supported workflows. The maintainer keeps the authoritative implementation plan with the private development evidence.

- `src/conversation/` retrieves and normalizes saved chat history. `src/export/` collects files, formats transcripts, and packages downloads.
- `src/popup/` contains the popup. `src/background/` coordinates jobs, `src/content/` runs the export in the source tab, and `src/offscreen/` holds the completed download. Shared models and messages live in `src/shared/`.
- `tests/` contains the automated suites and fixtures, `src/assets/icons/` contains extension icons, and `scripts/` handles builds and packaging.

## Build and Development

Use Node.js 26.15.1 to match the release workflow.

- `npm ci` installs the locked dependencies.
- `npm run typecheck` checks strict TypeScript.
- `npm test` runs the Node test suite.
- `npm run build` creates the unpacked extension in `dist/`.
- `npm run package` rebuilds, verifies distribution contents and notices, and writes the versioned ZIP to `release/`.

For manual testing, enable Developer mode at `chrome://extensions` in Chrome 148 or newer and load `dist/` as an unpacked extension.

## Coding Style

Use two spaces, single quotes in TypeScript and JavaScript, and semicolons. Match existing names such as `file-host.ts` and `collectFiles`. Keep the shared file model and collector authoritative, validate network and message payloads at their boundaries, and preserve first-party copyright headers. The project uses TypeScript for static checking.

## Testing

Use Node's test runner and assertions in `tests/*.test.mjs`. Run a focused suite with `node --test tests/files.test.mjs`. Preserve existing regressions and add focused coverage with deterministic, sanitized fixtures and test doubles. Use jsdom for DOM behavior and HTML sanitization. Manually check authenticated delivery, browser downloads, popup geometry, and clipboard behavior in Chrome.

## Commits and Pull Requests

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for owner authorization and recorded CLA acceptance. Use short, imperative commit subjects such as “Stabilize popup layout through export finalization.” Keep pull requests focused, describe the change and verification performed, link relevant issues, and include screenshots when they clarify a UI change. The maintainer controls official publication through the manually dispatched release workflow.
