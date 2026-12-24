// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const entryPoints = [
  'src/background/service-worker.ts', 'src/content/entry.ts', 'src/offscreen/document.ts', 'src/popup/popup.ts',
];
const staticFiles = new Map([
  ...[
    'manifest.json', 'popup/index.html', 'popup/popup.css', 'offscreen/index.html',
    ...[16, 32, 48, 128].map(size => 'assets/icons/' + size + '.png'),
  ].map(name => [name, 'src/' + name]),
  ['LICENSE', 'LICENSE'],
]);
const noticesFile = 'THIRD_PARTY_LICENSES.txt';
export const distributionFiles = [
  ...entryPoints.map(name => name.slice('src/'.length).replace(/\.ts$/, '.js')),
  ...staticFiles.keys(),
  noticesFile,
];

async function writeNotices(dist, inputs) {
  const packages = new Set(Object.keys(inputs)
    .map(input => /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(input)?.[1]).filter(Boolean));
  const notices = ['Third-party licenses for bundled browser code'];
  for (const name of [...packages].sort()) {
    const root = join('node_modules', name);
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const files = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name);
    const license = /^(?:licen[cs]e|copying)(?:[._ -].*)?$/i;
    const attribution = /^(?:notice|copyright|attributions?|authors)(?:[._ -].*)?$/i;
    if (!files.some(file => license.test(file))) throw new Error('Missing license notice for ' + name);
    const noticesForPackage = await Promise.all(files.filter(file => license.test(file) || attribution.test(file)).sort()
      .map(async file => file + '\n\n' + (await readFile(join(root, file), 'utf8')).trim()));
    const title = name + ' ' + manifest.version + ' (' + manifest.license + ')';
    if (name === 'dompurify') {
      // DOMPurify 3.5.2 embeds this Babel helper code in its published bundle.
      const babelNotice = await readFile(new URL('notices/babel-helpers.txt', import.meta.url), 'utf8');
      noticesForPackage.unshift('Distributed under the Apache-2.0 option.');
      noticesForPackage.push('Babel helpers 7.29.20 bundled by DOMPurify (MIT)\n\n' + babelNotice.trim());
    }
    notices.push(title + '\n\n' + noticesForPackage.join('\n\n'));
  }
  await writeFile(join(dist, noticesFile), notices.join('\n\n' + '='.repeat(64) + '\n\n') + '\n');
}

if (import.meta.main) {
  const { build } = await import('esbuild');
  const dist = 'dist';
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist);
  const { metafile } = await build({
    entryPoints,
    outbase: 'src',
    outdir: dist,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome148',
    loader: { '.txt': 'text' },
    minify: true,
    legalComments: 'eof',
    metafile: true,
  });

  for (const [name, source] of staticFiles) {
    const destination = join(dist, name);
    await mkdir(dirname(destination), { recursive: true });
    await cp(source, destination);
  }
  await writeNotices(dist, metafile.inputs);
  console.log('Built unpacked extension in ' + dist + '/');
}
