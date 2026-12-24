// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import { distributionFiles } from './build.mjs';

async function readJSON(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function releaseVersion(root = '.') {
  const [manifest, pkg, lock] = await Promise.all([
    readJSON(join(root, 'src/manifest.json')), readJSON(join(root, 'package.json')),
    readJSON(join(root, 'package-lock.json')),
  ]);
  const { version, name } = pkg;
  if (typeof version !== 'string' || !/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(version) ||
      version === '0.0.0' || version.split('.').some(part => Number(part) > 65535)) {
    throw new Error('Expected a three-component Chrome manifest version');
  }
  if ([manifest.version, lock.version, lock.packages?.['']?.version].some(value => value !== version) ||
      name !== 'chatgpt-conversation-exporter' || lock.name !== name || lock.packages?.['']?.name !== name) {
    throw new Error('Manifest, package and lockfile metadata must agree');
  }
  return version;
}

const pathCharacters = /^[A-Za-z0-9._/-]+$/;
function safePath(path) {
  return typeof path === 'string' && pathCharacters.test(path) &&
    path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

export async function readDistribution(dist, version) {
  const expected = new Set(distributionFiles);
  const directories = new Set();
  for (const file of expected) {
    for (let parent = posix.dirname(file); parent !== '.'; parent = posix.dirname(parent)) directories.add(parent);
  }
  const entries = new Map();
  for (const entry of await readdir(dist, { recursive: true, withFileTypes: true })) {
    const name = relative(dist, join(entry.parentPath, entry.name)).split(sep).join('/');
    if (!safePath(name)) throw new Error('Unsafe distribution path: ' + name);
    if (entry.isDirectory() && directories.has(name)) continue;
    if (!entry.isFile() || !expected.delete(name)) throw new Error('Unexpected distribution entry: ' + name);
    const bytes = await readFile(join(dist, name));
    if (!bytes.length) throw new Error('Empty distribution file: ' + name);
    entries.set(name, bytes);
  }
  if (expected.size) throw new Error('Missing distribution files: ' + [...expected].join(', '));

  function requireReference(path, extension) {
    if (!safePath(path) || !path.endsWith(extension) || !entries.has(path)) {
      throw new Error('Invalid distribution reference: ' + path);
    }
  }
  const manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
  if (manifest.version !== version) throw new Error('Packed manifest version must match source metadata');
  requireReference(manifest.background?.service_worker, '.js');
  requireReference(manifest.action?.default_popup, '.html');
  for (const icons of [manifest.icons, manifest.action?.default_icon]) {
    if (!icons || typeof icons !== 'object' || Array.isArray(icons) || !Object.keys(icons).length) {
      throw new Error('Missing manifest icons');
    }
    for (const path of Object.values(icons)) requireReference(path, '.png');
  }

  for (const page of distributionFiles.filter(name => name.endsWith('.html'))) {
    const directory = posix.dirname(page);
    const html = entries.get(page).toString('utf8');
    const resources = new Set(distributionFiles.filter(name =>
      posix.dirname(name) === directory && /\.(?:js|css)$/.test(name)));
    for (const [, tag, attributes] of html.matchAll(/<(script|link|img)\b([^>]*)>/gi)) {
      const kind = tag.toLowerCase();
      const match = kind === 'link'
        ? /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes)
        : /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes);
      const path = match?.[1] ?? match?.[2] ?? match?.[3];
      if (!path || !pathCharacters.test(path) || path.startsWith('/')) {
        throw new Error('Invalid HTML reference in ' + page);
      }
      const resolved = posix.join(directory, path);
      requireReference(resolved, kind === 'script' ? '.js' : kind === 'link' ? '.css' : '.png');
      if (kind !== 'img' && !resources.delete(resolved)) throw new Error('Unexpected HTML resource in ' + page);
    }
    if (resources.size) throw new Error('Missing HTML resources for ' + page + ': ' + [...resources].join(', '));
  }
  return new Map([...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

export async function verifyArchive(archive, entries) {
  const { unzipSync } = await import('fflate');
  const remaining = new Set(entries.keys());
  const unpacked = unzipSync(archive, {
    filter({ name, originalSize }) {
      if (!safePath(name)) throw new Error('Unsafe archive path: ' + name);
      if (!remaining.delete(name)) throw new Error('Unexpected or duplicate archive entry: ' + name);
      if (entries.get(name).length !== originalSize) throw new Error('Incorrect archive entry size: ' + name);
      return true;
    },
  });
  if (remaining.size) throw new Error('Missing archive entries: ' + [...remaining].join(', '));
  for (const [name, bytes] of entries) {
    if (bytes.compare(unpacked[name]) !== 0) throw new Error('Archive contents differ from dist: ' + name);
  }
}

if (import.meta.main) {
  const version = await releaseVersion();
  if (process.argv[2] === '--version') {
    console.log(version);
  } else {
    const entries = await readDistribution('dist', version);
    if (!entries.get('LICENSE').equals(await readFile('LICENSE'))) throw new Error('Packed license differs from source');
    const { zipSync } = await import('fflate');
    const archive = zipSync(Object.fromEntries(entries), { mtime: new Date(1980, 0, 1) });
    await verifyArchive(archive, entries);
    const output = 'release/chatgpt-conversation-exporter-' + version + '.zip';
    await mkdir('release', { recursive: true });
    await writeFile(output, archive);
    console.log('Packaged and verified ' + output);
  }
}
