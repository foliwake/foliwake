// Per-operation upload session (preview-preserve measurements): one operation never
// uploads or reads the same verified object twice, and reads an object the release it
// builds on references before uploading it. Integrity is unchanged: other bytes under a
// key are still refused, a missing object is still uploaded create-only.
import assert from 'node:assert/strict';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { REPO, cleanupAll, helpPage, open, readJson, setup, writeContent } from './helpers.js';

after(cleanupAll);

const KEY_JPG = path.join(REPO, 'test', 'fixtures', 'content', 'f10', 'outside', 'key.jpg');

const ops = (store, from, op, re) => store.log.slice(from).filter(([o, k]) => o === op && re.test(k)).map(([, k]) => k);
const dupes = (keys) => keys.filter((k, i) => keys.indexOf(k) !== i);

async function twoPagesSharingAnImage(ws) {
  await copyFile(KEY_JPG, path.join(ws, 'content', 'images', 'key.jpg'));
  await writeContent(ws, 'help.md', `${helpPage('Help with the key.')}\n![A key](./images/key.jpg)\n`);
  await writeContent(ws, 'questions.md', '---\nid: questions\npath: /questions\ntitle: Questions\n---\n\n# Questions\n\nSame key.\n\n![A key](./images/key.jpg)\n');
}

test('one operation uploads each object once, also when pages share media', async () => {
  const { ws, store, publisher } = await setup();
  await twoPagesSharingAnImage(ws);
  const mark = store.log.length;
  const result = await publisher.preview({ pages: ['help', 'questions'] });
  assert.equal(result.state, 'done', JSON.stringify(result));
  const puts = ops(store, mark, 'putCreateOnly', /^(preview\/(blobs|media)|media)\//);
  assert.ok(puts.some((k) => k.startsWith('media/')), 'media at the shared key');
  assert.ok(!puts.some((k) => k.startsWith('preview/media/')), 'no preview copy of media');
  assert.deepEqual(dupes(puts), [], 'no object PUT twice in one operation');
  const gets = ops(store, mark, 'get', /^(preview\/(blobs|media)|media)\//);
  assert.deepEqual(dupes(gets), [], 'no object read twice in one operation');
  publisher.close();
});

test('unchanged objects referenced by the base preview are verified by one read, not re-uploaded', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions'] });
  await twoPagesSharingAnImage(ws);
  assert.equal((await publisher.preview({})).state, 'done');
  await writeContent(ws, 'help.md', `${helpPage('Help edited, same key.')}\n![A key](./images/key.jpg)\n`);
  const mark = store.log.length;
  assert.equal((await publisher.preview({ pages: ['help', 'questions'] })).state, 'done');
  const puts = ops(store, mark, 'putCreateOnly', /^(preview\/(media|blobs)|media)\//);
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  const helpBody = `preview/blobs/sha256/${cr.entries['/help'].body.slice(7)}`;
  assert.deepEqual(puts, [helpBody], 'only the changed body is uploaded; the shared image and the unchanged questions body are verified in place');
  // Copies of live already in the base preview are verified in place too (no live read, no PUT).
  const liveReads = ops(store, mark, 'get', /^(media|blobs)\//);
  assert.deepEqual(liveReads, [], 'no live object read for copies the base preview already holds');
  publisher.close();
});

test('integrity unchanged: other bytes under an expected key are refused; a missing expected object is uploaded', async () => {
  const { ws, store, publisher } = await setup();
  await twoPagesSharingAnImage(ws);
  assert.equal((await publisher.preview({ pages: ['help', 'questions'] })).state, 'done');
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  const media = cr.entries['/help'].media[0];
  publisher.close();

  // A store that serves other bytes for the shared image: verify-first must not accept them, and
  // the create-only PUT that follows reports the existing object, whose read-back mismatches.
  const altered = {
    kind: store.kind,
    get: async (k) => {
      const real = await store.get(k);
      return k === media && real.status === 'ok' ? { ...real, body: Buffer.concat([real.body, Buffer.from('!')]) } : real;
    },
    putCreateOnly: (...a) => store.putCreateOnly(...a),
    putIfMatch: (...a) => store.putIfMatch(...a),
  };
  const bad = await open(ws, altered);
  const refused = await bad.preview({ pages: ['help'] });
  assert.equal(refused.state, 'failed');
  assert.equal(refused.code, 'PUBLISH_STORE_FAILED');
  assert.match(refused.message, /holds a missing or unexpected record/);
  assert.doesNotMatch(refused.message, /media\//);
  bad.close();

  // A store where the expected object is gone (until it is written again): it is uploaded create-only.
  const gone = new Set([media]);
  const missing = {
    kind: store.kind,
    get: async (k) => (gone.has(k) ? { status: 'missing' } : store.get(k)),
    putCreateOnly: async (k, bytes, ct) => {
      if (gone.delete(k)) return { status: 'created', token: '"recreated"' };
      return store.putCreateOnly(k, bytes, ct);
    },
    putIfMatch: (...a) => store.putIfMatch(...a),
  };
  const recreate = await open(ws, missing);
  const ok = await recreate.preview({ pages: ['help'] });
  assert.equal(ok.state, 'done', JSON.stringify(ok));
  assert.equal(gone.size, 0, 'the missing object was uploaded again');
  recreate.close();
});

test('publish: objects the live release references are verified in place, changed ones uploaded', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home'] });
  await writeContent(ws, 'index.md', `---\nid: home\npath: /\ntitle: Home edited\n---\n\n# Home edited\n\n\`\`\`component\nname: hero\ntitle: Learn at your own pace\ndescription: Short lessons and clear explanations.\nimage:\n  src: ./images/road.jpg\n  alt: A road through the countryside\n\`\`\`\n`);
  const mark = store.log.length;
  const result = await publisher.publish({ pages: ['home'] });
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  const puts = ops(store, mark, 'putCreateOnly', /^(media|blobs)\//);
  assert.equal(puts.length, 1, 'only the new body');
  assert.match(puts[0], /^blobs\//);
  publisher.close();
});

test('bounded concurrency: at most 8 object requests in flight; a failed upload stops the operation before any record or reference', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions', 'help'] });
  publisher.close();
  let inflight = 0;
  let max = 0;
  let failKey = null;
  const slow = (fn) => async (...a) => {
    inflight += 1;
    max = Math.max(max, inflight);
    try {
      await new Promise((r) => setTimeout(r, 5));
      if (failKey && a[0] === failKey) throw Object.assign(new Error('injected'), { name: 'StoreError' });
      return await fn(...a);
    } finally {
      inflight -= 1;
    }
  };
  const view = { kind: store.kind, get: slow((k) => store.get(k)), putCreateOnly: slow((...a) => store.putCreateOnly(...a)), putIfMatch: (...a) => store.putIfMatch(...a) };
  const p = await open(ws, view);
  assert.equal((await p.preview({})).state, 'done');
  assert.ok(max > 1 && max <= 8, `in flight at most 8 (saw ${max})`);
  p.close();

  // A store failure on one copy (others in flight): failed, the preview reference does not move,
  // no content release was written after the failure.
  const { StoreError } = await import('../../dist/store/errors.js');
  const before = await store.get('refs/preview.json');
  const releases = () => store.keys().filter((k) => k.startsWith('preview/content-releases/') || k.startsWith('preview/site-releases/')).length;
  const releasesBefore = releases();
  const live = await readJson(store, 'refs/live.json');
  const sr = await readJson(store, `site-releases/${live.site_release}.json`);
  const cr = await readJson(store, `content-releases/${sr.content_release}.json`);
  const media = cr.entries['/'].media[0];
  const failing = { ...view, get: async (k) => (k === media ? Promise.reject(new StoreError('unavailable', 'injected')) : view.get(k)) };
  await writeContent(ws, 'questions.md', '---\nid: questions\npath: /questions\ntitle: Questions\n---\n\n# Questions\n\nChanged for the failure.\n');
  // Make the copy necessary: a full preview copies every live object; the base preview holds them, so read-first
  // would verify them in place — hide the preview copy of `media` so the live object must be read.
  const hidden = { ...failing, get: async (k) => (k === `preview/${media}` ? { status: 'missing' } : failing.get(k)) };
  const q = await open(ws, hidden);
  const failed = await q.preview({});
  assert.equal(failed.state, 'failed');
  assert.equal(failed.code, 'PUBLISH_STORE_FAILED');
  assert.equal((await store.get('refs/preview.json')).token, before.token, 'preview unchanged');
  assert.equal(releases(), releasesBefore, 'no content or site release record was written after the failed upload');
  q.close();
});
