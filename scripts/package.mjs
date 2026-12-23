// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zipSync } from 'fflate';

const files = (await readdir('dist', { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name).slice('dist/'.length).replaceAll('\\', '/'))
  .sort();

const entries = Object.fromEntries(await Promise.all(files.map(async name =>
  [name, await readFile(join('dist', name))])));
const manifest = JSON.parse(await readFile('dist/manifest.json', 'utf8'));
const output = 'release/chatgpt-conversation-exporter-' + manifest.version + '.zip';
await mkdir('release', { recursive: true });
await writeFile(output, zipSync(entries, { mtime: new Date(1980, 0, 1) }));
console.log('Packaged ' + output);
