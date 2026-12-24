// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { build } from 'esbuild';

const dist = 'dist';
await rm(dist, { recursive: true, force: true });
await mkdir(dist);
const { metafile } = await build({
  entryPoints: ['src/background/service-worker.ts', 'src/content/entry.ts', 'src/offscreen/document.ts', 'src/popup/popup.ts'],
  outbase: 'src',
  outdir: dist,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome148',
  minify: true,
  legalComments: 'none',
  metafile: true,
});

for (const name of ['manifest.json', 'popup/index.html', 'popup/popup.css', 'offscreen/index.html', 'assets/icons']) {
  await cp(join('src', name), join(dist, name), { recursive: true });
}

const packages = new Set(Object.keys(metafile.inputs)
  .map(input => /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(input)?.[1]).filter(Boolean));
const notices = ['Third-party licenses for bundled browser code'];
for (const name of [...packages].sort()) {
  const root = join('node_modules', name);
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const files = (await readdir(root)).filter(file => /^(?:license|licence|copying)(?:[.-].*)?$/i.test(file));
  if (!files.length) throw new Error('Missing license notice for ' + name);
  const licenses = await Promise.all(files.sort().map(file => readFile(join(root, file), 'utf8')));
  notices.push(name + ' ' + manifest.version + ' (' + manifest.license + ')\n\n' +
    licenses.map(license => license.trim()).join('\n\n'));
}
await writeFile(join(dist, 'THIRD_PARTY_LICENSES.txt'), notices.join('\n\n' + '='.repeat(64) + '\n\n') + '\n');
console.log('Built unpacked extension in ' + dist + '/');
