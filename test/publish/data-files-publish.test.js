// Data files in releases (contract §3.1 `metadata.files`): a page that links a GeoJSON file with a companion is
// published with both files stored as they are at `media/<sha256>.<ext>`, listed in `entry.media`, and described
// in `metadata.files` without any storage key. The same bytes again are a no-op; an edit of only the data file or
// only the companion is a new source digest (a record-only edit: test/core/data-changes.test.js); `publish
// --expect` accepts a fresh preview and an entry the preview copied from live, both at the shared `media/` keys
// (no preview copy, nothing sent again at publish); a rollback brings back the old address, and both files stay
// stored.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { releaseDataFiles } from '../../dist/publish/release-data-files.js';
import { dataLinkTag } from '../content/data-helpers.js';
import { cleanupAll, live, readJson, setup } from './helpers.js';

after(cleanupAll);

const DATA = { allow: [], maxReleaseBytes: 50 * 1024 * 1024 };
const TROOPS = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { n: 1 }, geometry: { type: 'Point', coordinates: [24, 54.9] } },
    { type: 'Feature', properties: { n: 2 }, geometry: { type: 'Point', coordinates: [37.6, 55.7] } },
  ],
};
const RECORD = { schema: 'data-companions/1', companions: [{ file: 'troops.shp.zip', kind: 'shapefile-zip' }] };
const MAP = '---\nid: map\npath: /map\ntitle: Map\n---\n\n# Map\n\n[Army](./data/troops.geojson)\n';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function writeData(ws, file, value) {
  const target = path.join(ws, 'content', 'data', file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, typeof value === 'string' ? value : JSON.stringify(value));
}

async function dataSite() {
  const site = await setup({ data: DATA });
  await writeFile(path.join(site.ws, 'content', 'map.md'), MAP);
  await writeData(site.ws, 'troops.geojson', TROOPS);
  await writeData(site.ws, 'troops.geojson.companions.json', RECORD);
  await writeData(site.ws, 'troops.shp.zip', 'PK-zip-bytes');
  return site;
}

async function bodyOf(store, entry, prefix = '') {
  return (await store.get(`${prefix}blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8');
}

test('publish stores the data file and its companion; the record names no key; again is a no-op', async () => {
  const { store, publisher } = await dataSite();
  try {
    const published = await publisher.publish({ pages: ['map'], requestedBy: 'test' });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    const entry = (await live(store)).cr.entries['/map'];
    const geo = sha(JSON.stringify(TROOPS));
    const zip = sha('PK-zip-bytes');
    assert.deepEqual(entry.metadata.files, {
      'data/troops.geojson': {
        sha256: geo,
        ext: 'geojson',
        kind: 'geojson',
        type: 'application/geo+json',
        bytes: JSON.stringify(TROOPS).length,
        features: 2,
        companions: [
          {
            name: 'data/troops.shp.zip',
            sha256: zip,
            ext: 'zip',
            kind: 'shapefile-zip',
            type: 'application/zip',
            bytes: 'PK-zip-bytes'.length,
          },
        ],
      },
    });
    assert.deepEqual(entry.media, [`media/${geo}.geojson`, `media/${zip}.zip`].sort());
    const geoBytes = JSON.stringify(TROOPS).length;
    assert.deepEqual(releaseDataFiles((await live(store)).cr), [
      {
        name: 'data/troops.geojson',
        kind: 'geojson',
        contentType: 'application/geo+json',
        bytes: geoBytes,
        sha256: geo,
        ext: 'geojson',
        companionOf: null,
        features: 2,
      },
      {
        name: 'data/troops.shp.zip',
        kind: 'shapefile-zip',
        contentType: 'application/zip',
        bytes: 'PK-zip-bytes'.length,
        sha256: zip,
        ext: 'zip',
        companionOf: 'data/troops.geojson',
        features: 2,
      },
    ]);
    assert.equal((await store.get(`media/${geo}.geojson`)).body.toString('utf8'), JSON.stringify(TROOPS));
    assert.equal((await store.get(`media/${zip}.zip`)).body.toString('utf8'), 'PK-zip-bytes');
    const body = await bodyOf(store, entry);
    const link = dataLinkTag({ href: `/media/${geo}.geojson`, name: 'troops.geojson' });
    assert.ok(body.includes(`${link}Army</a>`), body);
    assert.doesNotMatch(body, /shp\.zip|\.zip"/, 'a companion never appears in the HTML');
    const again = await publisher.publish({ pages: ['map'], requestedBy: 'test' });
    assert.equal(again.state, 'noop', JSON.stringify(again));
  } finally {
    publisher.close();
  }
});

test('an edit of only the data file or only the companion is a new entry and a new source digest', async () => {
  const { ws, store, publisher } = await dataSite();
  try {
    const digests = [];
    const publishAndRead = async () => {
      const out = await publisher.publish({ pages: ['map'], requestedBy: 'test' });
      assert.equal(out.state, 'committed', JSON.stringify(out));
      digests.push((await live(store)).cr.entries['/map'].source_digest);
    };
    await publishAndRead();
    await writeData(ws, 'troops.geojson', { ...TROOPS, features: TROOPS.features.slice(1) });
    await publishAndRead();
    await writeData(ws, 'troops.shp.zip', 'PK-other-zip');
    await publishAndRead();
    assert.equal(new Set(digests).size, 3, `every edit is a new digest: ${digests.join(', ')}`);
  } finally {
    publisher.close();
  }
});

async function previewState(store) {
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  return readJson(store, `preview/content-releases/${sr.content_release}.json`);
}

test('publish --expect accepts a freshly rendered preview of a data page', async () => {
  const { store, publisher } = await dataSite();
  try {
    const preview = await publisher.preview({ requestedBy: 'test' });
    assert.equal(preview.state, 'done', JSON.stringify(preview));
    const cr = await previewState(store);
    const geo = sha(JSON.stringify(TROOPS));
    assert.ok(cr.entries['/map'].media.includes(`media/${geo}.geojson`), 'preview lists the shared key');
    assert.equal((await store.get(`media/${geo}.geojson`)).status, 'ok');
    assert.equal((await store.get(`preview/media/${geo}.geojson`)).status, 'missing', 'no preview copy');
    assert.equal(cr.entries['/map'].metadata.files['data/troops.geojson'].sha256, geo, 'no key in the record');
    const expect = { preview: preview.siteRelease };
    const mark = store.log.length;
    const published = await publisher.publish({ pages: ['map'], requestedBy: 'test', expect });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    const created = (op) => op === 'putCreateOnly' || op === 'putStreamCreateOnly';
    const sent = store.log.slice(mark).filter(([op, key]) => created(op) && key.startsWith('media/'));
    assert.deepEqual(sent, [], 'publish sends no file the preview stored');
    const liveEntry = (await live(store)).cr.entries['/map'];
    assert.deepEqual(liveEntry.metadata.files, cr.entries['/map'].metadata.files, 'the same record in both channels');
  } finally {
    publisher.close();
  }
});

test('publish --expect accepts a data page the preview copied from live', async () => {
  const { store, publisher } = await dataSite();
  try {
    assert.equal((await publisher.publish({ pages: ['map'], requestedBy: 'test' })).state, 'committed');
    const preview = await publisher.preview({ pages: ['help'], requestedBy: 'test' });
    assert.equal(preview.state, 'done', JSON.stringify(preview));
    const copied = (await previewState(store)).entries['/map'];
    const liveEntry = (await live(store)).cr.entries['/map'];
    assert.deepEqual(copied.metadata.files, liveEntry.metadata.files);
    assert.deepEqual(copied.media, liveEntry.media, 'a copy of live lists the same shared keys');
    for (const key of copied.media) assert.equal((await store.get(key)).status, 'ok', key);
    const expect = { preview: preview.siteRelease };
    const again = await publisher.publish({ pages: ['map'], requestedBy: 'test', expect });
    assert.equal(again.state, 'noop', JSON.stringify(again));
  } finally {
    publisher.close();
  }
});

test('a rollback links the old data address again; both files stay stored', async () => {
  const { ws, store, publisher } = await dataSite();
  try {
    assert.equal((await publisher.publish({ pages: ['map'], requestedBy: 'test' })).state, 'committed');
    const first = await live(store);
    const oldKey = `media/${sha(JSON.stringify(TROOPS))}.geojson`;
    const changed = { ...TROOPS, features: TROOPS.features.slice(1) };
    await writeData(ws, 'troops.geojson', changed);
    assert.equal((await publisher.publish({ pages: ['map'], requestedBy: 'test' })).state, 'committed');
    const newKey = `media/${sha(JSON.stringify(changed))}.geojson`;
    assert.ok((await live(store)).cr.entries['/map'].media.includes(newKey));
    const back = await publisher.rollback({ to: first.ref.site_release, requestedBy: 'test' });
    assert.equal(back.state, 'committed', JSON.stringify(back));
    const entry = (await live(store)).cr.entries['/map'];
    assert.ok(entry.media.includes(oldKey));
    assert.ok((await bodyOf(store, entry)).includes(`href="/${oldKey}"`));
    assert.equal((await store.get(oldKey)).status, 'ok');
    assert.equal((await store.get(newKey)).status, 'ok');
  } finally {
    publisher.close();
  }
});
