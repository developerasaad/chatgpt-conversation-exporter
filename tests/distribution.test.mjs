// Copyright (c) 2026 Asaad Khan.
// Licensed under the project's source-available license. See LICENSE.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { distributionFiles } from '../scripts/build.mjs';
import { readDistribution, releaseVersion, verifyArchive } from '../scripts/package.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'chat-exporter-distribution-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('release version requires matching Chrome-compatible source and lockfile metadata', async t => {
  const root = await fixture(t);
  const name = 'chatgpt-conversation-exporter';
  await mkdir(join(root, 'src'));
  async function setup(version, manifestVersion = version, lockVersion = version, rootVersion = version) {
    await Promise.all([
      writeFile(join(root, 'src/manifest.json'), JSON.stringify({ version: manifestVersion })),
      writeFile(join(root, 'package.json'), JSON.stringify({ name, version })),
      writeFile(join(root, 'package-lock.json'), JSON.stringify({
        name, version: lockVersion, packages: { '': { name, version: rootVersion } },
      })),
    ]);
  }
  await setup('1.0.0');
  assert.equal(await releaseVersion(root), '1.0.0');
  for (const invalid of ['1.0', '01.0.0', '0.0.0', '1.0.65536', '1.0.0-rc.1', '1.0.0\n', 1]) {
    await setup(invalid);
    await assert.rejects(releaseVersion(root), /Chrome manifest version/);
  }
  for (const versions of [
    ['1.0.0', '2.0.0'], ['1.0.0', '1.0.0', '2.0.0'], ['1.0.0', '1.0.0', '1.0.0', '2.0.0'],
  ]) {
    await setup(...versions);
    await assert.rejects(releaseVersion(root), /metadata must agree/);
  }
});

test('distribution rejects missing licenses, extras, empty entries, invalid paths and mismatched manifests', async t => {
  const dist = await fixture(t);
  const put = (name, bytes) => writeFile(join(dist, name), bytes);
  const inputs = new Map();
  for (const file of distributionFiles) {
    const fromSource = /\.(?:html|json)$/.test(file);
    inputs.set(file, fromSource ? await readFile(new URL('../src/' + file, import.meta.url), 'utf8') : 'Fixture');
    await mkdir(dirname(join(dist, file)), { recursive: true });
    await put(file, inputs.get(file));
  }
  const manifest = JSON.parse(inputs.get('manifest.json'));
  const prior = await readDistribution(dist, manifest.version);
  assert.deepEqual([...prior.keys()].sort(), [...distributionFiles].sort());
  for (const license of ['LICENSE', 'THIRD_PARTY_LICENSES.txt']) {
    await rm(join(dist, license));
    await assert.rejects(readDistribution(dist, manifest.version), /Missing distribution files/);
    await put(license, inputs.get(license));
  }
  await put('unintended.js.map', 'Fixture');
  await assert.rejects(readDistribution(dist, manifest.version), /Unexpected distribution entry/);
  await rm(join(dist, 'unintended.js.map'));
  await put('popup/popup.js', '');
  await assert.rejects(readDistribution(dist, manifest.version), /Empty distribution file/);
  await put('popup/popup.js', inputs.get('popup/popup.js'));
  await assert.rejects(readDistribution(dist, '2.0.0'), /Packed manifest version/);

  manifest.action.default_popup = '../popup/index.html';
  await put('manifest.json', JSON.stringify(manifest));
  await assert.rejects(readDistribution(dist, manifest.version), /Invalid distribution reference/);
  await put('manifest.json', inputs.get('manifest.json'));
  const popup = inputs.get('popup/index.html');
  await put('popup/index.html', popup.replace('popup.js', '../../entry.js'));
  await assert.rejects(readDistribution(dist, manifest.version), /Invalid distribution reference/);
  await put('popup/index.html', popup.replace(/<link[^>]+>/, ''));
  await assert.rejects(readDistribution(dist, manifest.version), /Missing HTML resources/);
});

test('archive verification checks names, duplicates, omissions, and bytes', async () => {
  const entries = new Map([
    ['LICENSE', Buffer.from('License')], ['popup/popup.js', Buffer.from('JS source')],
  ]);
  const input = Object.fromEntries(entries);
  await verifyArchive(zipSync(input), entries);
  for (const name of ['../source.js', '/abs.js', 'root/manifest.json']) {
    await assert.rejects(verifyArchive(zipSync({ ...input, [name]: Buffer.from('Fixture') }), entries),
      /Unsafe archive path|Unexpected or duplicate archive entry/);
  }
  await assert.rejects(verifyArchive(zipSync({ LICENSE: input.LICENSE }), entries), /Missing archive entries/);
  await assert.rejects(verifyArchive(zipSync({ ...input, LICENSE: Buffer.from('Changed') }), entries),
    /Archive contents differ/);
  const duplicate = Buffer.from(zipSync({ ...input, 'L1CENSE': input.LICENSE }));
  for (let index = duplicate.indexOf('L1CENSE'); index !== -1; index = duplicate.indexOf('L1CENSE')) {
    duplicate.write('LICENSE', index);
  }
  await assert.rejects(verifyArchive(duplicate, entries), /duplicate archive entry: LICENSE/);
});
