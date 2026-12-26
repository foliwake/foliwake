// Code deploy speed (2026-11-12): a whole-site rebuild and its release check the objects that
// already exist without transferring their bytes (the store's MD5 ETag, stored-bytes.ts), run up to
// `objectConcurrency` object requests at a time, and still end exactly as before: the same releases,
// every object holding the bytes its address names, and nothing live after any failure.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { forgetContentEtags } from '@foliwake/versioned-repository/store';
import { DEFAULT_OBJECT_CONCURRENCY, objectConcurrencyOf } from '../../dist/publish/object-copy.js';
import { createS3Store } from '../../dist/store/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { fakeS3 } from '../store/fake-s3.js';
import { cleanupAll, commitCode, editFile, live, makeWorkspace, open, readJson } from './helpers.js';

after(cleanupAll);

const PAGES = ['home', 'help', 'questions'];
const MEDIA = /(^|\/)media\//;

/** A live site with every page published and previewed, then new code prepared (as `code deploy` finds it). */
async function deployableSite(t, { store, publisher: options = {} }) {
  const ws = await makeWorkspace();
  const publisher = await open(ws, store, options);
  t.after(() => publisher.close());
  assert.ok(['committed', 'done'].includes((await publisher.init({ requestedBy: 'test' })).state));
  assert.ok(['committed', 'done'].includes((await publisher.publish({ pages: PAGES, requestedBy: 'test' })).state));
  assert.equal((await publisher.preview({ requestedBy: 'test' })).state, 'done');
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* new code */\n`);
  commitCode(ws, 'new code');
  const prepared = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  return { ws, publisher, code: prepared.codeRelease };
}

async function deploy(publisher, code) {
  const rebuilt = await publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(rebuilt.state, 'done', JSON.stringify(rebuilt));
  const released = await publisher.commitMigration({ preview: rebuilt.siteRelease, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(released.state), JSON.stringify(released));
  return { rebuilt, released };
}

const pair = async (store) => {
  const { sr } = await live(store);
  return { content: sr.content_release, code: sr.code_release };
};

test('objectConcurrency: the option, else FOLIWAKE_STORE_CONCURRENCY, else 16; 1–64 only', () => {
  assert.equal(DEFAULT_OBJECT_CONCURRENCY, 16);
  assert.equal(objectConcurrencyOf(undefined, {}), 16);
  assert.equal(objectConcurrencyOf(undefined, { FOLIWAKE_STORE_CONCURRENCY: '4' }), 4);
  assert.equal(objectConcurrencyOf(2, { FOLIWAKE_STORE_CONCURRENCY: '4' }), 2);
  for (const bad of ['0', '65', '1.5', 'many']) assert.throws(() => objectConcurrencyOf(undefined, { FOLIWAKE_STORE_CONCURRENCY: bad }), TypeError, bad);
  assert.throws(() => objectConcurrencyOf(0, {}), TypeError);
});

test('a deploy against a store with MD5 ETags transfers no media bytes, and releases exactly what the plain read-back path releases', async (t) => {
  forgetContentEtags();
  const fake = fakeS3({ md5Etags: true });
  const fast = await deployableSite(t, { store: createS3Store(fake.options) });
  const mark = fake.state.log.length;
  await deploy(fast.publisher, fast.code);
  const media = fake.state.log.slice(mark).filter((e) => MEDIA.test(e.key));
  assert.ok(media.length > 0, 'the deploy checked the media');
  assert.deepEqual(media.filter((e) => e.method === 'PUT'), [], 'no media object uploaded again');
  assert.deepEqual(media.filter((e) => e.method === 'GET' && e.status !== 304), [], 'every media check was a 304: no media byte transferred');

  // The same site on a store without conditional reads (every check reads the bytes): the same pair goes live.
  forgetContentEtags();
  const memory = createMemoryStore();
  const plain = await deployableSite(t, { store: memory });
  await deploy(plain.publisher, plain.code);
  assert.deepEqual(await pair(createS3Store(fake.options)), await pair(memory));
});

test('one object request at a time or sixteen: the same preview and the same live release', async (t) => {
  const results = [];
  for (const objectConcurrency of [1, 16]) {
    forgetContentEtags();
    const fake = fakeS3({ md5Etags: true });
    const store = createS3Store(fake.options);
    const site = await deployableSite(t, { store, publisher: { objectConcurrency } });
    const { rebuilt } = await deploy(site.publisher, site.code);
    const previewSr = await readJson(store, `preview/site-releases/${rebuilt.siteRelease}.json`);
    results.push({ preview: previewSr.content_release, live: await pair(store), objects: [...fake.objects.keys()].filter((k) => !k.includes('releases/') && !k.startsWith('code-provenance/') && !k.startsWith('refs/') && !k.startsWith('provenance/') && !k.startsWith('preview/provenance/')).sort() });
  }
  assert.deepEqual(results[0], results[1]);
});

test('a failed object check during the release fails it cleanly: live unchanged, and a retry releases the reviewed pair', async (t) => {
  forgetContentEtags();
  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  const site = await deployableSite(t, { store });
  const rebuilt = await site.publisher.prepareMigration({ codeRelease: site.code, requestedBy: 'test' });
  assert.equal(rebuilt.state, 'done');
  const before = await readJson(store, 'refs/live.json');
  let failed = 0;
  fake.state.override = (method, key) => (method === 'GET' && /^media\//.test(key) && failed++ === 0 ? { status: 503, code: 'ServiceUnavailable' } : null);
  const refused = await site.publisher.commitMigration({ preview: rebuilt.siteRelease, requestedBy: 'test' }).catch((error) => ({ state: 'threw', error }));
  assert.ok(!['committed', 'done'].includes(refused.state), JSON.stringify(refused));
  assert.equal(failed > 0, true, 'the injected failure was hit');
  assert.deepEqual(await readJson(store, 'refs/live.json'), before, 'live is unchanged');

  fake.state.override = null;
  const retried = await site.publisher.commitMigration({ preview: rebuilt.siteRelease, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(retried.state), JSON.stringify(retried));
  assert.equal((await pair(store)).code, site.code);
});

test('a failed upload during the rebuild fails it cleanly: preview and live unchanged', async (t) => {
  forgetContentEtags();
  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  const site = await deployableSite(t, { store });
  const preview = await readJson(store, 'refs/preview.json');
  const liveRef = await readJson(store, 'refs/live.json');
  // The new code changes no page body, so fail the first content release upload of the rebuild.
  fake.state.override = (method, key) => (method === 'PUT' && key.startsWith('preview/content-releases/') ? { status: 403, code: 'AccessDenied' } : null);
  const result = await site.publisher.prepareMigration({ codeRelease: site.code, requestedBy: 'test' }).catch((error) => ({ state: 'threw', error }));
  assert.notEqual(result.state, 'done', JSON.stringify(result));
  fake.state.override = null;
  assert.deepEqual(await readJson(store, 'refs/preview.json'), preview);
  assert.deepEqual(await readJson(store, 'refs/live.json'), liveRef);
});

test('integrity unchanged: a live object holding other bytes than its address names refuses the release', async (t) => {
  forgetContentEtags();
  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  const site = await deployableSite(t, { store });
  const rebuilt = await site.publisher.prepareMigration({ codeRelease: site.code, requestedBy: 'test' });
  assert.equal(rebuilt.state, 'done');
  const before = await readJson(store, 'refs/live.json');
  const mediaKey = [...fake.objects.keys()].find((k) => /^media\//.test(k));
  assert.ok(mediaKey, 'the site has a live media object');
  const other = Buffer.from('not the image');
  fake.objects.set(mediaKey, { body: other, etag: `"${(await import('node:crypto')).createHash('md5').update(other).digest('hex')}"` });
  const refused = await site.publisher.commitMigration({ preview: rebuilt.siteRelease, requestedBy: 'test' }).catch((error) => ({ state: 'threw', error }));
  assert.ok(!['committed', 'done'].includes(refused.state), JSON.stringify(refused));
  assert.match(JSON.stringify(refused.error?.message ?? refused), /holds a missing or unexpected record/);
  assert.deepEqual(await readJson(store, 'refs/live.json'), before);
});
