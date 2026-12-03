// A sync reads pages with the default dialect of the code it is given, as preview and publication
// will: a section error in a remote source's page stops the snapshot here, not at publication.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { syncSource } from '../../dist/sources/coordinator.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from './helpers.js';

const TRAILING_SEPARATOR = '---\nid: p\npath: /lessons/p\ntitle: P\n---\n# P\n\nA\n\n---\n';
const METADATA_ONLY = '---\nid: p\npath: /lessons/p\ntitle: P\n---\n# P\n\nA\n\n---\n\n:::section-metadata\n\nstyle: dark\n\n:::\n';

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('sections-sync-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await Promise.all([deployment, ...dirs].map(removeDir));
});

async function lessonSite() {
  const dir = await tempDir('sections-sync');
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  await mkdir(path.join(dir, 'lessons'), { recursive: true });
  await writeFile(path.join(dir, 'lessons', 'p.md'), TRAILING_SEPARATOR);
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'lessons', plugin: 'local-markdown', owns: ['/lessons'], settings: { root: './lessons' } },
  ];
  return makeSite({ dir, sources, registry });
}

test('without a default the page is fine; with blocks-v3 its trailing separator is a SECTION_EMPTY warning, the sync is accepted', async () => {
  const site = await lessonSite();
  const plain = await syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: null }) });
  assert.equal(plain.status, 'selected', JSON.stringify(plain.diagnostics));

  const sectioned = await syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: null, authoringDefault: 'blocks-v3' }) });
  assert.ok(sectioned.diagnostics.some((d) => d.code === 'SECTION_EMPTY' && d.severity === 'warning'), JSON.stringify(sectioned));
  assert.equal(sectioned.accepted, true, JSON.stringify(sectioned.diagnostics));

  // A section error still stops the snapshot: a section with only metadata.
  await writeFile(path.join(path.dirname(site.stateDir), 'lessons', 'p.md'), METADATA_ONLY);
  const refused = await syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: null, authoringDefault: 'blocks-v3' }) });
  assert.ok(refused.diagnostics.some((d) => d.code === 'SECTION_METADATA_ONLY' && d.severity === 'error'), JSON.stringify(refused));
  assert.equal(refused.accepted, false);
});
