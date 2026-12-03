// Editing text or an
// image while a publication or preview runs must not mix versions within one
// release. Also: source_digest covers images, and onProgress events.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import sharp from 'sharp';

import { createPublishMediaProvider } from '../../dist/media/index.js';
import { sha256Hex } from '../../dist/shared/canonical.js';
import { pageInputDigest } from '../../dist/shared/page-inputs.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, live, readJson, REPO, setup } from './helpers.js';

after(cleanupAll);

const ORIGINAL_TEXT = 'Learn at your own pace';
const EDITED_TEXT = 'Edited while the operation ran';

async function replacementImage() {
  return sharp({ create: { width: 1700, height: 500, channels: 3, background: { r: 250, g: 0, b: 120 } } }).jpeg().toBuffer();
}

// Variant URLs/keys the pinned (original) image must produce.
async function expectedVariants(keyPrefix) {
  const media = createPublishMediaProvider({ contentRoot: path.join(REPO, 'content'), keyPrefix });
  const description = await media.describe('images/road.jpg');
  return { description, keys: media.artifacts().map((a) => a.key).sort(), artifacts: media.artifacts() };
}

async function readRelease(store, channel) {
  const prefix = channel === 'preview' ? 'preview/' : '';
  const ref = await readJson(store, `refs/${channel}.json`);
  const sr = await readJson(store, `${prefix}site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `${prefix}content-releases/${sr.content_release}.json`);
  const home = cr.entries['/'];
  const body = (await store.get(`${prefix}blobs/sha256/${home.body.slice(7)}`)).body.toString('utf8');
  return { ref, home, body };
}

for (const channel of ['live', 'preview']) {
  for (const editAt of ['afterPin', 'afterSnapshot']) {
    test(`no mixing (${channel}, edit in ${editAt}): text, variants and media keys all from the pinned version`, async () => {
      let edit = null;
      const store = createMemoryStore();
      const { ws, publisher } = await setup({
        store,
        hooks: {
          [editAt]: async () => {
            if (!edit) return;
            const run = edit;
            edit = null;
            await run();
          },
        },
      });
      const indexFile = path.join(ws, 'content/index.md');
      const imageFile = path.join(ws, 'content/images/road.jpg');
      const originalMarkdown = await readFile(indexFile);
      const originalImage = await readFile(imageFile);
      const newImage = await replacementImage();
      edit = async () => {
        await writeFile(indexFile, originalMarkdown.toString('utf8').replace(ORIGINAL_TEXT, EDITED_TEXT));
        await writeFile(imageFile, newImage);
      };
      const run = () => (channel === 'live' ? publisher.publish({ pages: ['home'] }) : publisher.preview({ pages: ['home'] }));

      const first = await run();
      assert.ok(['committed', 'done'].includes(first.state), JSON.stringify(first));
      assert.equal(edit, null, 'the edit really happened during the operation');
      const prefix = channel === 'preview' ? 'preview/' : '';
      const expected = await expectedVariants(prefix);
      const release = await readRelease(store, channel);
      assert.ok(release.body.includes(ORIGINAL_TEXT) && !release.body.includes(EDITED_TEXT), 'body text is the pinned version');
      assert.deepEqual(release.home.media, expected.keys, 'media keys are the pinned image variants');
      assert.ok(release.body.includes(`srcset="${expected.description.srcset.map((v) => `${v.url} ${v.width}w`).join(', ')}"`), 'body references the pinned variants');
      assert.ok(release.body.includes('width="960" height="400"'), 'pinned dimensions, not the edited 1700×500');
      for (const artifact of expected.artifacts) {
        assert.deepEqual((await store.get(artifact.key)).body, artifact.bytes, `${artifact.key} holds the pinned variant bytes`);
      }
      assert.equal(
        release.home.source_digest,
        pageInputDigest({ markdownBytes: originalMarkdown, images: [{ path: 'images/road.jpg', bytes: originalImage }] }),
      );
      assert.ok(!store.keys().some((k) => k.includes(sha256Hex(originalImage)) || k.includes(sha256Hex(newImage))), 'originals never uploaded');

      // The edit appears only with the next operation.
      const second = await run();
      assert.ok(['committed', 'done'].includes(second.state));
      const next = await readRelease(store, channel);
      assert.ok(next.body.includes(EDITED_TEXT) && !next.body.includes(ORIGINAL_TEXT));
      assert.ok(next.body.includes('width="1700" height="500"'));
      assert.equal(next.home.media.length, 4, '480, 960, 1600 and 1700');
      assert.equal(next.home.media.filter((key) => release.home.media.includes(key)).length, 0);
      assert.equal(next.home.source_digest, pageInputDigest({ markdownBytes: await readFile(indexFile), images: [{ path: 'images/road.jpg', bytes: newImage }] }));
      if (channel === 'preview') {
        assert.equal((await live(store)).cr.entries['/'], undefined, 'preview never publishes');
      }
      publisher.close();
    });
  }
}

test('source_digest covers images: an image-only edit is a change; an unchanged republish is still a no-op', async () => {
  const { ws, store, publisher } = await setup();
  assert.equal((await publisher.publish({ pages: ['home'] })).state, 'committed');
  const before = (await live(store)).cr.entries['/'];
  assert.equal((await publisher.publish({ pages: ['home'] })).state, 'noop');

  await writeFile(path.join(ws, 'content/images/road.jpg'), await replacementImage());
  const result = await publisher.publish({ pages: ['home'] });
  assert.equal(result.state, 'committed');
  const afterEdit = (await live(store)).cr.entries['/'];
  assert.notEqual(afterEdit.source_digest, before.source_digest, 'image-only edit changes source_digest');
  assert.deepEqual(JSON.parse(publisher.invalidations(result.operationId)[0].urls), ['/']);
  assert.equal((await publisher.publish({ pages: ['home'] })).state, 'noop', 'no-op check still works');
  publisher.close();
});

test('onProgress reports stages with pages and never breaks the operation', async () => {
  const events = [];
  const { publisher } = await setup({
    onProgress: (event) => {
      events.push(event);
      throw new Error('a broken progress printer');
    },
  });
  const published = await publisher.publish({ pages: ['home'], requestedBy: 'owner' });
  assert.equal(published.state, 'committed');
  const mine = events.filter((e) => e.operationId === published.operationId);
  // 'building': one event before the first page and one after each page built (`built`: done of total).
  assert.deepEqual(mine.map((e) => e.stage), ['validating', 'preparing-images', 'building', 'building', 'uploading', 'committing', 'committed', 'purging']);
  assert.deepEqual(mine.filter((e) => e.stage === 'building').map((e) => e.built), [{ done: 0, total: 1 }, { done: 1, total: 1 }]);
  for (const { committedAt, finalDueAt, built, ...event } of mine) {
    assert.deepEqual(event, { operationId: published.operationId, kind: 'content_publish', stage: event.stage, pages: ['home'] });
    // Only the live commit carries the publisher's commit time and when the final cache refresh is due.
    if (event.stage === 'committed') assert.ok(Number.isFinite(committedAt) && finalDueAt >= committedAt);
    else assert.equal(committedAt ?? finalDueAt, undefined);
    if (event.stage !== 'building') assert.equal(built, undefined);
  }
  await publisher.runInvalidations({ wait: true });

  events.length = 0;
  const previewed = await publisher.preview({});
  assert.equal(previewed.state, 'done');
  assert.deepEqual(events.map((e) => e.stage), ['validating', 'preparing-images', 'building', 'building', 'building', 'building', 'uploading', 'committing', 'committed', 'done']);
  assert.deepEqual(events.filter((e) => e.stage === 'building').at(-1).built, { done: 3, total: 3 });
  assert.deepEqual(events[0].pages, [], 'default preview: no requested pages');
  assert.deepEqual(events.at(-1).pages, ['help', 'home', 'questions']);
  assert.ok(events.every((e) => e.kind === 'preview'));
  publisher.close();
});
