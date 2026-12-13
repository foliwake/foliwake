// Previews written before media keys were shared (file layer slice 2, contract §2 no-copy amendment) list
// `preview/media/<sha256>.<ext>`. They keep working with this engine, and nothing is migrated or deleted:
// the preview origin serves their media from the key they list, `publish --expect` publishes them, a
// selected-page update keeps their entries as they are, and a migration commit copies their media to live.
// Such a preview is made here from a current one: its entries' media keys under `preview/`, the bytes
// only there (a store without the shared objects of the preview-only pages, as an older engine left it).
import assert from 'node:assert/strict';
import { copyFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import {
  canonicalBytes,
  contentReleaseId,
  contentReleaseRecord,
  newSiteReleaseId,
} from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import {
  REPO,
  cleanupAll,
  commitCode,
  editFile,
  helpPage,
  live,
  open,
  readJson,
  setup,
  writeContent,
} from './helpers.js';

const servers = [];
after(async () => {
  for (const server of servers) server.close();
  await cleanupAll();
});

const KEY_JPG = path.join(REPO, 'test', 'fixtures', 'content', 'f10', 'outside', 'key.jpg');
const JSON_TYPE = 'application/json';

async function helpWithImage(ws) {
  await copyFile(KEY_JPG, path.join(ws, 'content', 'images', 'key.jpg'));
  await writeContent(ws, 'help.md', `${helpPage('Help with a key.')}\n![A key](./images/key.jpg)\n`);
}

async function previewRelease(store) {
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  return { ref, sr, cr };
}

// A copy of `store` without `dropped` keys, as a new memory store.
async function copyWithout(store, dropped) {
  const copy = createMemoryStore();
  for (const key of store.keys()) {
    if (dropped.has(key)) continue;
    const object = await store.get(key);
    await copy.putCreateOnly(key, object.body, object.contentType);
  }
  return copy;
}

// The current preview as an older engine wrote it, in its place in the chain (same parent): every media key
// under `preview/`, its bytes copied there.
async function writeOldPreview(store) {
  const { ref, sr, cr } = await previewRelease(store);
  const entries = {};
  for (const [entryPath, entry] of Object.entries(cr.entries)) {
    for (const key of entry.media) {
      const object = await store.get(key);
      await store.putCreateOnly(`preview/${key}`, object.body, object.contentType);
    }
    entries[entryPath] = { ...entry, media: entry.media.map((key) => `preview/${key}`) };
  }
  const oldCr = contentReleaseRecord(entries, cr.html_contract);
  const crId = contentReleaseId(oldCr);
  await store.putCreateOnly(`preview/content-releases/${crId}.json`, canonicalBytes(oldCr), JSON_TYPE);
  const srId = newSiteReleaseId();
  const oldSr = { ...sr, content_release: crId };
  await store.putCreateOnly(`preview/site-releases/${srId}.json`, canonicalBytes(oldSr), JSON_TYPE);
  const { token } = await store.get('refs/preview.json');
  const newRef = { ...ref, generation: ref.generation + 1, site_release: srId };
  assert.equal((await store.putIfMatch('refs/preview.json', canonicalBytes(newRef), token, JSON_TYPE)).status, 'ok');
  return srId;
}

// An older engine's store: the shared objects of `pages`' media are not there, only their preview/ copies.
async function oldEngineStore(store, pages) {
  const { cr } = await previewRelease(store);
  const shared = Object.values(cr.entries)
    .filter((entry) => pages.includes(entry.page_id))
    .flatMap((entry) => entry.media.map((key) => key.slice('preview/'.length)));
  assert.ok(shared.length > 0, 'the pages have media');
  return { store: await copyWithout(store, new Set(shared)), shared };
}

function request(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
}

async function originPort(store, channel) {
  const server = await startOrigin({ port: 0, log() {}, store, site: 'local', channel });
  servers.push(server);
  return server.address().port;
}

test('an older preview: its media open on preview, publish --expect publishes it, an update keeps it', async () => {
  const site = await setup();
  assert.equal(
    (await site.publisher.publish({ pages: ['home', 'questions'], requestedBy: 'test' })).state,
    'committed',
  );
  await helpWithImage(site.ws);
  assert.equal((await site.publisher.preview({ requestedBy: 'test' })).state, 'done');
  const oldPreview = await writeOldPreview(site.store);
  site.publisher.close();
  const { store, shared } = await oldEngineStore(site.store, ['help']);
  const publisher = await open(site.ws, store);
  try {
    const previewPort = await originPort(store, 'preview');
    for (const key of shared) assert.equal(await request(previewPort, `/${key}`), 200, `${key} opens on preview`);

    await writeContent(
      site.ws,
      'questions.md',
      '---\nid: questions\npath: /questions\ntitle: Q\n---\n\n# Q\n\nEdited.\n',
    );
    const update = await publisher.preview({ pages: ['questions'], requestedBy: 'test' });
    assert.equal(update.state, 'done', JSON.stringify(update));
    const updated = await previewRelease(store);
    assert.equal(updated.sr.parent, oldPreview, 'the update was made on the older preview');
    const kept = Object.values(updated.cr.entries).find((entry) => entry.page_id === 'help');
    assert.deepEqual(
      kept.media,
      shared.map((key) => `preview/${key}`),
      'the older entry is kept as it was',
    );

    const expect = { preview: update.siteRelease };
    const published = await publisher.publish({ pages: ['help'], requestedBy: 'test', expect });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    assert.deepEqual((await live(store)).cr.entries['/help'].media, shared, 'live lists the shared keys');
    const livePort = await originPort(store, 'live');
    for (const key of shared) assert.equal(await request(livePort, `/${key}`), 200, `${key} is live`);
  } finally {
    publisher.close();
  }
});

test('an older migration preview: the commit copies its preview/ media to live', async () => {
  const site = await setup();
  assert.equal(
    (await site.publisher.publish({ pages: ['home', 'questions'], requestedBy: 'test' })).state,
    'committed',
  );
  await helpWithImage(site.ws);
  await editFile(site.ws, 'styles/styles.css', (text) => `${text}\n/* new code */\n`);
  commitCode(site.ws, 'new code');
  const code = (await site.publisher.prepareCode({ requestedBy: 'test' })).codeRelease;
  const rebuilt = await site.publisher.prepareMigration({ codeRelease: code, add: ['help'], requestedBy: 'test' });
  assert.equal(rebuilt.state, 'done', JSON.stringify(rebuilt));
  const oldPreview = await writeOldPreview(site.store);
  site.publisher.close();
  const { store, shared } = await oldEngineStore(site.store, ['help']);
  const publisher = await open(site.ws, store);
  try {
    for (const key of shared) assert.equal((await store.get(key)).status, 'missing', `${key}: only the preview copy`);
    const released = await publisher.commitMigration({ preview: oldPreview, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(released.state), JSON.stringify(released));
    for (const key of shared) {
      const copied = await store.get(key);
      assert.equal(copied.status, 'ok', `${key} copied to live`);
      assert.deepEqual(copied.body, (await store.get(`preview/${key}`)).body);
    }
    assert.deepEqual((await live(store)).cr.entries['/help'].media, shared);
  } finally {
    publisher.close();
  }
});
