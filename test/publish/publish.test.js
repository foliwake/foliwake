import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import sharp from 'sharp';

import { digestRecord, sha256Hex } from '../../dist/shared/canonical.js';
import { pageInputDigest } from '../../dist/shared/page-inputs.js';
import { cleanupAll, editFile, helpPage, live, questionsPage, readJson, REPO, setup, writeContent, writes } from './helpers.js';

after(cleanupAll);

const entryDigest = (entry, html_contract = 2) =>
  digestRecord({ page_id: entry.page_id, body: entry.body, metadata: entry.metadata, media: entry.media, html_contract });

test('publish: selected pages only, entry shape, body blob and media under published URLs', async () => {
  const { store, publisher } = await setup();
  const result = await publisher.publish({ pages: ['home', 'questions'], requestedBy: 'owner' });
  assert.equal(result.state, 'committed');
  assert.equal(result.generation, 2);
  const { ref, sr, cr } = await live(store);
  assert.equal(ref.operation, result.operationId);
  assert.equal(sr.operation.kind, 'content_publish');
  assert.deepEqual(sr.operation.pages, ['home', 'questions']);
  assert.deepEqual(Object.keys(cr.entries).sort(), ['/', '/questions'], 'help is not published');
  const home = cr.entries['/'];
  assert.equal(home.page_id, 'home');
  assert.deepEqual(home.metadata, { title: 'Welcome', description: null, components: ['hero'], authoring: null });
  // The demo image (960×400) is published as two re-encoded variants
  // (480w, 960w); the original file is never uploaded.
  const road = await readFile(path.join(REPO, 'content/images/road.jpg'));
  assert.equal(home.media.length, 2);
  const widths = [];
  for (const key of home.media) {
    assert.match(key, /^media\/[0-9a-f]{64}\.jpg$/);
    const media = await store.get(key);
    assert.equal(media.contentType, 'image/jpeg');
    assert.equal(key, `media/${sha256Hex(media.body)}.jpg`, 'key = digest of the variant bytes');
    assert.notDeepEqual(media.body, road);
    const meta = await sharp(media.body).metadata();
    assert.equal(meta.exif, undefined, 'metadata stripped');
    widths.push(meta.width);
  }
  assert.deepEqual(widths.sort((a, b) => a - b), [480, 960]);
  assert.ok(!store.keys().some((k) => k.includes(sha256Hex(road))), 'original never uploaded');
  const body = await store.get(`blobs/sha256/${home.body.slice(7)}`);
  assert.equal(body.contentType, 'text/html; charset=utf-8');
  for (const key of home.media) assert.ok(body.body.toString().includes(`/${key}`), 'body uses /media/<hex>.<ext>');
  assert.match(body.body.toString(), /srcset="\/media\/[0-9a-f]{64}\.jpg 480w, \/media\/[0-9a-f]{64}\.jpg 960w" sizes="\(max-width: 68rem\) 100vw, 68rem" width="960" height="400"/);
  const homeSrc = await readFile(path.join(REPO, 'content/index.md'));
  assert.equal(home.source_digest, pageInputDigest({ markdownBytes: homeSrc, images: [{ path: 'images/road.jpg', bytes: road }] }));

  await publisher.runInvalidations({ wait: true });
  const purges = publisher.purgeLog();
  assert.deepEqual(purges.map((p) => p.phase), ['immediate', 'immediate', 'final', 'final']);
  assert.deepEqual(purges.at(-1).urls, ['/', '/questions']);
  publisher.close();
});

test('6.1 publish A while B has edits: B and its image stay unpublished; / entry byte-identical', async () => {
  const snapshots = [];
  const { ws, store, publisher } = await setup({ hooks: { afterSnapshot: async (info) => snapshots.push(info) } });
  await publisher.publish({ pages: ['home', 'questions'] });
  const before = await live(store);

  // Draft A: questions edited. Draft B: index.md uses a new image.
  await writeContent(ws, 'questions.md', questionsPage('Draft A answer.'));
  await copyFile(path.join(REPO, 'content/images/road.jpg'), path.join(ws, 'content/images/bridge.jpg'));
  await writeFile(path.join(ws, 'content/images/bridge.jpg'), Buffer.concat([await readFile(path.join(ws, 'content/images/bridge.jpg')), Buffer.from('B')]));
  await editFile(ws, 'content/index.md', (t) => t.replace('./images/road.jpg', './images/bridge.jpg').replace('Learn at', 'Draft B: learn at'));
  const bridgeHex = sha256Hex(await readFile(path.join(ws, 'content/images/bridge.jpg')));

  snapshots.length = 0;
  const result = await publisher.publish({ pages: ['questions'] });
  assert.equal(result.state, 'committed');
  assert.deepEqual(snapshots[0].rendered, ['questions'], 'index.md (draft B) is not rendered');
  assert.deepEqual(snapshots[0].mediaRead, [], "B's bridge.jpg is not read");
  const afterState = await live(store);
  assert.deepEqual(afterState.cr.entries['/'], before.cr.entries['/'], '/ entry unchanged byte for byte');
  assert.notDeepEqual(afterState.cr.entries['/questions'], before.cr.entries['/questions']);
  assert.ok(!store.keys().some((k) => k.includes(bridgeHex)), "B's image never uploaded");
  for (const key of store.keys().filter((k) => k.startsWith('content-releases/'))) {
    assert.ok(!JSON.stringify(await readJson(store, key)).includes(bridgeHex), `${key} has no B media`);
  }
  const intentInvalidation = publisher.invalidations(result.operationId);
  assert.deepEqual(JSON.parse(intentInvalidation[0].urls), ['/questions'], 'invalidate /questions only');
  publisher.close();
});

test('content error in a selected page → failed with diagnostics and no store writes; unselected errors ignored', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'questions.md', questionsPage('ok').replace('# Questions', '## Questions'));
  const mark = store.log.length;
  const failed = await publisher.publish({ pages: ['questions'] });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.code, 'PUBLISH_CONTENT_INVALID');
  assert.ok(failed.diagnostics.some((d) => d.code === 'CONTENT_H1_COUNT' && d.file === 'content/questions.md'));
  assert.equal(writes(store, mark).length, 0, 'no store writes');
  assert.equal((await live(store)).ref.generation, 1);

  // The broken questions page does not block publishing another page.
  const ok = await publisher.publish({ pages: ['help'] });
  assert.equal(ok.state, 'committed');
  assert.deepEqual(Object.keys((await live(store)).cr.entries), ['/help']);
  publisher.close();
});

test('missing source never removes a live entry; unknown page fails', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['questions', 'help'] });
  const { rm } = await import('node:fs/promises');
  await rm(path.join(ws, 'content/help.md'));
  const result = await publisher.publish({ pages: ['help'] });
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_PAGE_NOT_FOUND');
  await writeContent(ws, 'questions.md', questionsPage('Changed.'));
  assert.equal((await publisher.publish({ pages: ['questions'] })).state, 'committed');
  assert.ok((await live(store)).cr.entries['/help'], 'help still live although its source is gone');
  publisher.close();
});

test('path owned by a different live page → PUBLISH_PATH_TAKEN; path change moves the entry', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['questions', 'help'] });
  await writeContent(ws, 'help.md', helpPage('Moved.', '/questions'));
  await writeContent(ws, 'questions.md', questionsPage('x').replace('path: /questions', 'path: /faq'));
  const mark = store.log.length;
  // Only help selected: /questions is still owned by live "questions".
  const taken = await publisher.publish({ pages: ['help'] });
  assert.equal(taken.state, 'failed');
  assert.equal(taken.code, 'PUBLISH_PATH_TAKEN');
  assert.equal(writes(store, mark).length, 0);

  await writeContent(ws, 'help.md', helpPage('Moved.', '/support'));
  const moved = await publisher.publish({ pages: ['help'] });
  assert.equal(moved.state, 'committed');
  const { cr } = await live(store);
  assert.deepEqual(Object.keys(cr.entries).sort(), ['/questions', '/support']);
  assert.equal(cr.entries['/support'].page_id, 'help');
  assert.deepEqual(JSON.parse(publisher.invalidations(moved.operationId)[0].urls), ['/help', '/support']);
  publisher.close();
});

test('publishing an unchanged page is a no-op without CAS', async () => {
  const { store, publisher } = await setup();
  await publisher.publish({ pages: ['questions'] });
  const mark = store.log.length;
  const again = await publisher.publish({ pages: ['questions'] });
  assert.equal(again.state, 'noop');
  assert.equal(writes(store, mark).length, 0);
  publisher.close();
});

test('unpublish removes entries by page_id; not-live page errors', async () => {
  const { store, publisher } = await setup();
  await publisher.publish({ pages: ['questions', 'help'] });
  const notLive = await publisher.unpublish({ pages: ['home'] });
  assert.equal(notLive.state, 'failed');
  assert.equal(notLive.code, 'PUBLISH_NOT_LIVE');
  const result = await publisher.unpublish({ pages: ['help'], requestedBy: 'owner' });
  assert.equal(result.state, 'committed');
  const { sr, cr } = await live(store);
  assert.deepEqual(Object.keys(cr.entries), ['/questions']);
  assert.equal(sr.operation.kind, 'unpublish');
  assert.deepEqual(JSON.parse(publisher.invalidations(result.operationId)[0].urls), ['/help']);
  publisher.close();
});

test('AC3: 200 pages, one edit → exactly one render and one new body blob; all other entries identical', async () => {
  const snapshots = [];
  const { ws, store, publisher } = await setup({ hooks: { afterSnapshot: async (info) => snapshots.push(info) } });
  await mkdir(path.join(ws, 'content/gen'), { recursive: true });
  const ids = [];
  for (let i = 0; i < 200; i++) {
    const id = `page-${i}`;
    ids.push(id);
    await writeFile(path.join(ws, 'content/gen', `${id}.md`), `---\nid: ${id}\npath: /gen/${id}\ntitle: Page ${i}\n---\n\n# Page ${i}\n\nText ${i}.\n`);
  }
  assert.equal((await publisher.publish({ pages: ids })).state, 'committed');
  const before = await live(store);
  const keysBefore = new Set(store.keys());

  await writeFile(path.join(ws, 'content/gen/page-17.md'), `---\nid: page-17\npath: /gen/page-17\ntitle: Page 17\n---\n\n# Page 17\n\nEdited.\n`);
  snapshots.length = 0;
  const result = await publisher.publish({ pages: ['page-17'] });
  assert.equal(result.state, 'committed');
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0].rendered, ['page-17'], 'exactly one page rendered out of 203');
  assert.deepEqual(snapshots[0].mediaRead, [], "unselected pages' media (home's road.jpg) not read");
  const afterState = await live(store);
  const newKeys = store.keys().filter((k) => !keysBefore.has(k));
  assert.equal(newKeys.filter((k) => k.startsWith('blobs/')).length, 1, 'exactly one new body blob');
  assert.equal(newKeys.filter((k) => k.startsWith('media/')).length, 0);
  assert.deepEqual(newKeys.filter((k) => !k.startsWith('blobs/')).map((k) => k.split('/')[0]).sort(), ['content-releases', 'site-releases']);
  assert.equal(Object.keys(afterState.cr.entries).length, 200);
  for (const [p, entry] of Object.entries(before.cr.entries)) {
    if (p === '/gen/page-17') {
      assert.notEqual(entryDigest(afterState.cr.entries[p]), entryDigest(entry));
      continue;
    }
    assert.deepEqual(afterState.cr.entries[p], entry);
    assert.equal(entryDigest(afterState.cr.entries[p]), entryDigest(entry));
  }
  assert.deepEqual(JSON.parse(publisher.invalidations(result.operationId)[0].urls), ['/gen/page-17']);
  publisher.close();
});
