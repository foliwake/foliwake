// Site blocks in a source sync: a sync checks `blocks-v2` pages against the block
// definitions of the LIVE code release, as preview and publication compile them. Before this,
// the sync built pages without definitions, so every `blocks-v2` page of a remote source (Drive)
// was BLOCKS_PACK_MISSING and the snapshot was never selected.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { parsePack } from '../../dist/content/pack.js';
import { readLiveSiteBlocks } from '../../dist/operations/site-content.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, setup } from '../publish/helpers.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, registryOf, removeDir, tempDir } from './helpers.js';

const TIP = { label: { ru: 'Совет' }, fields: [{ name: 'title', type: 'heading', level: 3 }, { name: 'body', type: 'text', max: null }] };
const pack = (blocks) => parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks })).pack;

const LESSON = `---
id: tip-lesson
path: /lessons/tip
title: Tip
lang: ru
authoring: blocks-v2
---
# Tip

## Зеркала {#mirrors}

:::tip

### Смотрите в зеркала

Перед перестроением.

:::
`;

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('site-blocks-sync-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await Promise.all([deployment, ...dirs].map(removeDir));
  await cleanupAll();
});

/** A site with two sources (so the sync goes through acquisition), the lesson in `lessons`. */
async function lessonSite() {
  const dir = await tempDir('site-blocks-sync');
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  await mkdir(path.join(dir, 'lessons'), { recursive: true });
  await writeFile(path.join(dir, 'lessons', 'tip.md'), LESSON);
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { id: 'lessons', plugin: 'local-markdown', owns: ['/lessons'], settings: { root: './lessons' } },
  ];
  return makeSite({ dir, sources, registry });
}
const codes = (result) => result.diagnostics.map((d) => d.code);

test('a blocks-v2 page syncs against the definitions it is given; an unknown block is a content error', async () => {
  const site = await lessonSite();
  const synced = await syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: pack({ tip: TIP }) }) });
  assert.equal(synced.status, 'selected', JSON.stringify(synced.diagnostics));
  assert.deepEqual(synced.items.map((i) => [i.native_id, i.path]), [['tip-lesson', '/lessons/tip']]);

  const other = await syncSource(await lessonSite(), 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: pack({ note: TIP }) }) });
  assert.notEqual(other.status, 'selected');
  assert.ok(!codes(other).includes('BLOCKS_PACK_MISSING'), 'the given definitions are used');
  assert.ok(other.diagnostics.some((d) => /tip/.test(d.message)), JSON.stringify(other.diagnostics));
});

test('soft checks (as every sync of a configured site reads live code): an unknown block is a warning and the snapshot is selected', async () => {
  const soft = await syncSource(await lessonSite(), 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: pack({ note: TIP }), soft: true }) });
  assert.equal(soft.status, 'selected', JSON.stringify(soft.diagnostics));
  const unknown = soft.diagnostics.find((d) => d.code === 'BLOCKS_UNKNOWN');
  assert.equal(unknown?.severity, 'warning', JSON.stringify(soft.diagnostics));
});

test('without definitions (or with a problem reading them) the page is BLOCKS_PACK_MISSING with that reason', async () => {
  const none = await syncSource(await lessonSite(), 'lessons', { registry, publishedPages: NO_PUBLISHED });
  assert.notEqual(none.status, 'selected');
  assert.ok(codes(none).includes('BLOCKS_PACK_MISSING'), JSON.stringify(none.diagnostics));

  const problem = await syncSource(await lessonSite(), 'lessons', { registry, publishedPages: NO_PUBLISHED, siteBlocks: async () => ({ pack: null, problem: 'The site has no live code release yet.' }) });
  const missing = problem.diagnostics.find((d) => d.code === 'BLOCKS_PACK_MISSING');
  assert.match(missing?.message ?? '', /no live code release yet/);
});

test('a cancellation while the definitions are read ends the job: nothing is selected', async () => {
  const controller = new AbortController();
  const result = await syncSource(await lessonSite(), 'lessons', {
    registry,
    publishedPages: NO_PUBLISHED,
    signal: controller.signal,
    siteBlocks: async () => {
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { pack: pack({ tip: TIP }) };
    },
  });
  assert.notEqual(result.status, 'selected', JSON.stringify(result));
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'SOURCE_CANCELLED');
});

test('readLiveSiteBlocks: no live release, live code without blocks, live code with blocks', async () => {
  const empty = await readLiveSiteBlocks(createMemoryStore());
  assert.equal(empty.pack, null);
  assert.match(empty.problem, /no live code release yet/);

  const { ws, store, publisher } = await setup();
  try {
    const before = await readLiveSiteBlocks(store);
    assert.equal(before.pack, null);
    assert.match(before.problem, /defines no site blocks/);

    await mkdir(path.join(ws, 'components', 'tip'), { recursive: true });
    await writeFile(path.join(ws, 'components', 'tip', 'tip.json'), JSON.stringify(TIP));
    await writeFile(path.join(ws, 'components', 'tip', 'tip.css'), '[data-component="tip"] { border: 1px solid; }\n');
    await editFile(ws, 'components/components.json', (text) => {
      const descriptor = JSON.parse(text);
      descriptor.components.tip = { css: true, js: false };
      return `${JSON.stringify(descriptor, null, 2)}\n`;
    });
    commitCode(ws, 'tip block');
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    const promoted = await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
    assert.equal(promoted.state, 'committed', JSON.stringify(promoted));

    const after = await readLiveSiteBlocks(store);
    assert.equal(after.problem, undefined);
    assert.deepEqual([...after.pack.blocks.keys()], ['tip']);
  } finally {
    publisher.close();
  }
});
