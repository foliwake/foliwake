// `data-file-name` in releases: the same value as in dev although the address is a hash, also for a file behind a
// pointer, and the same on live, in preview and on every branch host (they serve one stored body). Renaming a data
// file without changing its bytes keeps the address, so the name is the only thing that tells: the rename must be a
// new source digest, a change in `page changes`, a miss of the page cache and a new body on live.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { pageCacheIn } from '../../dist/content/page-cache.js';
import { readPageDataInputs } from '../../dist/content/page-data-inputs.js';
import { comparePages } from '../../dist/core/content/changes.js';
import { pointerBytes } from '../../dist/files/pointer.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { pageInputDigest } from '../../dist/shared/page-inputs.js';
import { DATA, TROOPS, dataLinkTag } from '../content/data-helpers.js';
import { cleanupAll, live, readJson, setup } from './helpers.js';

after(cleanupAll);

const BYTES = JSON.stringify(TROOPS);
const MP3 = 'ID3-talk';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pageOf = (links) => `---\nid: map\npath: /map\ntitle: Map\n---\n\n# Map\n\n${links}\n`;
const namesIn = (html) => [...html.matchAll(/ data-file-name="([^"]*)"/g)].map((match) => match[1]);

async function write(ws, file, text) {
  const target = path.join(ws, 'content', ...file.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text);
}

async function siteOf(links, files) {
  const site = await setup({ data: DATA });
  await write(site.ws, 'map.md', pageOf(links));
  for (const [file, text] of Object.entries(files)) await write(site.ws, file, text);
  return site;
}

/** The page as `foliwake dev` renders it, through `pageCache` when given. */
async function devPage(ws, pageCache = null) {
  const built = await buildSite({ cwd: ws, data: DATA, pageCache });
  return built.pages.find((page) => page.id === 'map');
}

async function bodyOf(store, entry, prefix = '') {
  const blob = await store.get(`${prefix}blobs/sha256/${entry.body.slice('sha256:'.length)}`);
  return blob.body.toString('utf8');
}

async function previewBody(store) {
  const ref = await readJson(store, 'refs/preview.json');
  const release = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  const content = await readJson(store, `preview/content-releases/${release.content_release}.json`);
  return bodyOf(store, content.entries['/map'], 'preview/');
}

async function publishMap(publisher) {
  const published = await publisher.publish({ pages: ['map'], requestedBy: 'test' });
  assert.equal(published.state, 'committed', JSON.stringify(published).slice(0, 600));
}

test('dev, preview and live carry the same names, with different addresses', async () => {
  const links = '[Army](./data/two%20words.geojson) [Listen](./audio/talk.mp3)';
  const pointer = pointerBytes({ sha256: sha(MP3), bytes: MP3.length, type: 'audio/mpeg' });
  const { ws, store, publisher } = await siteOf(links, {
    'data/two words.geojson': BYTES,
    'audio/talk.mp3.ptr': pointer,
  });
  try {
    await store.putCreateOnly(`media/${sha(MP3)}.mp3`, Buffer.from(MP3), 'audio/mpeg');
    const names = ['two words.geojson', 'talk.mp3'];
    const dev = (await devPage(ws)).body;
    assert.deepEqual(namesIn(dev), names);
    assert.ok(dev.includes('href="/media/data/two%20words.geojson"'), dev);

    const preview = await publisher.preview({ requestedBy: 'test' });
    assert.equal(preview.state, 'done', JSON.stringify(preview).slice(0, 600));
    await publishMap(publisher);
    const released = await bodyOf(store, (await live(store)).cr.entries['/map']);
    assert.deepEqual(namesIn(released), names);
    assert.ok(released.includes(`href="/media/${sha(BYTES)}.geojson"`), released);
    assert.equal(await previewBody(store), released);
  } finally {
    publisher.close();
  }
});

test('a rename with identical bytes is a change and reaches live; the cached page is not reused', async () => {
  const { ws, store, publisher } = await siteOf('[Army](./data/old.geojson)', { 'data/old.geojson': BYTES });
  const digests = new Map([['data/old.geojson', digestBytes(Buffer.from(BYTES))]]);
  const cache = pageCacheIn(path.join(ws, '.foliwake'), 'test', {}, { digestOf: (file) => digests.get(file) });
  const stateOfMap = async () => {
    const { rows } = await comparePages({ cwd: ws, contentRoot: path.join(ws, 'content'), store, data: DATA });
    return rows.find((row) => row.id === 'map').state;
  };
  try {
    assert.deepEqual(namesIn((await devPage(ws, cache)).body), ['old.geojson']);
    await publishMap(publisher);
    const before = (await live(store)).cr.entries['/map'];
    assert.equal(await stateOfMap(), 'unchanged');

    await rename(path.join(ws, 'content/data/old.geojson'), path.join(ws, 'content/data/new.geojson'));
    digests.delete('data/old.geojson');
    digests.set('data/new.geojson', digestBytes(Buffer.from(BYTES)));
    await write(ws, 'map.md', pageOf('[Army](./data/new.geojson)'));
    assert.equal(await stateOfMap(), 'changed');
    assert.deepEqual(namesIn((await devPage(ws, cache)).body), ['new.geojson']);

    await publishMap(publisher);
    const now = (await live(store)).cr.entries['/map'];
    assert.deepEqual(now.media, before.media, 'the same stored file');
    assert.notEqual(now.source_digest, before.source_digest);
    const link = dataLinkTag({ href: `/media/${sha(BYTES)}.geojson`, name: 'new.geojson' });
    assert.ok((await bodyOf(store, now)).includes(`${link}Army</a>`));
  } finally {
    publisher.close();
  }
});

test('the page fingerprint covers the name of a data file by itself, also of a pointer', async () => {
  const pointer = pointerBytes({ sha256: sha(MP3), bytes: MP3.length, type: 'audio/mpeg' });
  const files = { 'a/old.mp3': MP3, 'a/new.mp3': MP3, 'a/old.mp3.ptr': pointer, 'a/new.mp3.ptr': pointer };
  const { ws, publisher } = await siteOf('No links.', files);
  publisher.close();
  // Same Markdown bytes and same file bytes on purpose: only the name differs.
  const digestOf = async (source, behindPointer) => {
    const file = { kind: 'audio', companions: [], ...(behindPointer ? { pointer: true } : {}) };
    const data = await readPageDataInputs(path.join(ws, 'content'), { [source]: file });
    return pageInputDigest({ markdownBytes: Buffer.from('same'), data });
  };
  for (const behindPointer of [false, true]) {
    const before = await digestOf('a/old.mp3', behindPointer);
    assert.equal(await digestOf('a/old.mp3', behindPointer), before);
    assert.notEqual(await digestOf('a/new.mp3', behindPointer), before);
  }
});
