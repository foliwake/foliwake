// Metadata values are literal: nothing in `:::section-metadata` is an image. So what a connector
// fetches, and what a sync requires it to have supplied, follows the effective dialect of the page.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { documentImageReferences } from '../../dist/content/page.js';
import { imageReferences } from '../../dist/sources/plugin-helpers.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from './helpers.js';

const page = ({ authoring = null } = {}) => `---
id: metadata-image
path: /lessons/metadata-image
title: Metadata image
${authoring ? `authoring: ${authoring}\n` : ''}---
:::section-metadata

note: ![x](missing.png)

:::

# Title
`;

const REAL_IMAGE = `---
id: real-image
path: /lessons/real-image
title: Real image
authoring: blocks-v3
---
:::section-metadata

note: ![x](missing.png)

:::

# Title

![y](present.png)
`;

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('sections-images-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await Promise.all([deployment, ...dirs].map(removeDir));
});

async function siteWithPage(markdown) {
  const dir = await tempDir('sections-images');
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  await mkdir(path.join(dir, 'lessons'), { recursive: true });
  await writeFile(path.join(dir, 'lessons', 'page.md'), markdown);
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'lessons', plugin: 'local-markdown', owns: ['/lessons'], settings: { root: './lessons' } },
  ];
  return makeSite({ dir, sources, registry });
}

test('image discovery follows the effective dialect: the default, unless the page names another', () => {
  assert.deepEqual(documentImageReferences(page()), ['missing.png'], 'no default: an ordinary paragraph');
  assert.deepEqual(documentImageReferences(page(), 'blocks-v3'), [], 'the default says v3');
  assert.deepEqual(documentImageReferences(page({ authoring: 'blocks-v3' })), [], 'the page says v3');
  assert.deepEqual(documentImageReferences(page({ authoring: 'blocks-v2' }), 'blocks-v3'), ['missing.png'], 'the page opts out');
  assert.deepEqual(documentImageReferences(REAL_IMAGE), ['present.png'], 'images outside metadata stay');
});

test('imageReferences takes the default, as a connector receives it', () => {
  const bytes = new TextEncoder().encode(page());
  assert.deepEqual(imageReferences(bytes, 'page.md', { authoringDefault: 'blocks-v3' }), []);
  assert.deepEqual(imageReferences(bytes, 'page.md').map((ref) => ref.path), ['missing.png']);
});

test('a sync on a site whose default is blocks-v3 accepts an image-like metadata value', async () => {
  const site = await siteWithPage(page());
  const synced = await syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: null, authoringDefault: 'blocks-v3' }) });
  assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));
});

test('the default is available before media are read: without it the same page asks for the image', async () => {
  const site = await siteWithPage(page());
  const synced = await syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: null }) });
  assert.notEqual(synced.status, 'selected');
});
