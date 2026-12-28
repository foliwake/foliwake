// No-copy preview and publish (contract §2): a previewed file is stored once, at its shared key
// `media/<sha256>.<ext>`, and the publish of the reviewed preview neither sends its bytes again nor reads them back
// (counted here at the store). An object of another size at the key is not trusted; `verifyExisting`
// (FOLIWAKE_VERIFY_EXISTING=1) reads an existing object back instead; an object skipped by its size that is gone
// after the commit is reported, and a failed check after the commit never hides it. A size check never stands in for
// the digest check of an untrusted preview's kept objects. A migration commit copies no shared media and still
// refuses one that is missing or holds other bytes. A previewed-only file is 404 on live:
// test/origin-streaming/data-media.test.js.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { forgetContentEtags, rememberContentEtag } from '@foliwake/versioned-repository/store';
import { committedPageUrls } from '../../dist/cli/commands.js';
import { copyPreviewObjectToLive, requireSharedObject } from '../../dist/publish/object-copy.js';
import { previewChecks, previewCopies, trustObject } from '../../dist/publish/preview-compose.js';
import { blobKey } from '../../dist/publish/records.js';
import { createUploadSession, verifyExistingOf } from '../../dist/publish/upload-session.js';
import { objectWarningLines } from '../../dist/operations/content-operation.js';
import { createS3Store } from '../../dist/store/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { fakeS3 } from '../store/fake-s3.js';
import { REPO, cleanupAll, commitCode, dbIn, editFile, helpPage, live, open, readJson, setup } from './helpers.js';

after(cleanupAll);

const DATA = { allow: [], maxReleaseBytes: 50 * 1024 * 1024 };
const MB = 1000 * 1000;
const WALK = '---\nid: walk\npath: /walk\ntitle: Walk\n---\n\n# Walk\n\n[Listen](./audio/walk.mp3)\n';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

// An MP3 of `bytes` bytes: an ID3 signature (all the audio check reads), then filler.
function mp3Of(bytes) {
  const file = Buffer.alloc(bytes, 0x55);
  file.write('ID3', 0, 'latin1');
  return file;
}

// The memory store, with the bytes it is sent and sends back per call kind, for `media/` keys only.
function countingStore(store = createMemoryStore()) {
  const counts = { put: 0, get: 0, head: 0 };
  const isMedia = (key) => key.startsWith('media/') || key.startsWith('preview/media/');
  return {
    counts,
    reset: () => Object.assign(counts, { put: 0, get: 0, head: 0 }),
    kind: store.kind,
    log: store.log,
    keys: () => store.keys(),
    async get(key) {
      const result = await store.get(key);
      if (isMedia(key) && result.status === 'ok') counts.get += result.body.byteLength;
      return result;
    },
    async head(key) {
      if (isMedia(key)) counts.head += 1;
      return store.head(key);
    },
    putCreateOnly(key, bytes, contentType) {
      if (isMedia(key)) counts.put += bytes.byteLength;
      return store.putCreateOnly(key, bytes, contentType);
    },
    // Data files are streamed (src/publish/upload-files.ts): the bytes a streamed write declares are sent.
    putStreamCreateOnly(key, body, options) {
      if (isMedia(key)) counts.put += options.bytes;
      return store.putStreamCreateOnly(key, body, options);
    },
    putIfMatch: (...args) => store.putIfMatch(...args),
  };
}

async function walkSite(store, file, second = null) {
  const site = await setup({ store, data: DATA });
  await mkdir(path.join(site.ws, 'content', 'audio'), { recursive: true });
  await writeFile(path.join(site.ws, 'content', 'audio', 'walk.mp3'), file);
  if (second) await writeFile(path.join(site.ws, 'content', 'audio', 'more.mp3'), second);
  const more = second ? '\n[More](./audio/more.mp3)\n' : '';
  await writeFile(path.join(site.ws, 'content', 'walk.md'), `${WALK}${more}`);
  return site;
}

async function previewEntry(store, entryPath) {
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  return (await readJson(store, `preview/content-releases/${sr.content_release}.json`)).entries[entryPath];
}

const mediaKeys = (store) => store.keys().filter((key) => /(^|\/)media\//.test(key));

test('a 20 MB MP3: preview then publish → one object; the publish sends and reads 0 of its bytes', async () => {
  const file = mp3Of(20 * MB);
  const key = `media/${sha(file)}.mp3`;
  const store = countingStore();
  const { publisher } = await walkSite(store, file);
  try {
    const preview = await publisher.preview({ pages: ['walk'], requestedBy: 'test' });
    assert.equal(preview.state, 'done', JSON.stringify(preview));
    assert.deepEqual((await previewEntry(store, '/walk')).media, [key], 'the preview lists the shared key');
    assert.equal(store.counts.put, file.byteLength, 'the preview sent the file once');
    store.reset();
    const expect = { preview: preview.siteRelease };
    const published = await publisher.publish({ pages: ['walk'], requestedBy: 'test', expect });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    assert.deepEqual({ put: store.counts.put, get: store.counts.get }, { put: 0, get: 0 }, 'no file byte sent or read');
    assert.ok(store.counts.head >= 1, 'the publish asked the store whether it has the file');
    assert.deepEqual(mediaKeys(store), [key], 'one object for preview and live');
    store.reset();
    assert.equal((await publisher.preview({ pages: ['walk'], requestedBy: 'test' })).state, 'done');
    assert.deepEqual({ put: store.counts.put, get: store.counts.get }, { put: 0, get: 0 }, 'a second preview: none');
  } finally {
    publisher.close();
  }
});

test('an object of another size at the shared key is not trusted: the create-only PUT refuses it', async () => {
  const file = mp3Of(64 * 1024);
  const store = createMemoryStore();
  await store.putCreateOnly(`media/${sha(file)}.mp3`, Buffer.from('ID3 not these bytes'), 'audio/mpeg');
  const { publisher } = await walkSite(store, file);
  try {
    const refused = await publisher.preview({ pages: ['walk'], requestedBy: 'test' });
    assert.equal(refused.state, 'failed', JSON.stringify(refused));
    assert.equal(refused.code, 'PUBLISH_STORE_FAILED');
    assert.match(refused.message, /holds a missing or unexpected record/);
    assert.doesNotMatch(refused.message, /media\//);
  } finally {
    publisher.close();
  }
});

test('verifyExisting (FOLIWAKE_VERIFY_EXISTING=1) reads an existing object back, not trusting its size', async () => {
  assert.equal(verifyExistingOf(undefined, { FOLIWAKE_VERIFY_EXISTING: '1' }), true);
  assert.equal(verifyExistingOf(undefined, {}), false);
  assert.equal(verifyExistingOf(false, { FOLIWAKE_VERIFY_EXISTING: '1' }), false, 'the option wins');
  const file = mp3Of(64 * 1024);
  const store = countingStore();
  const { ws, publisher } = await walkSite(store, file);
  const preview = await publisher.preview({ pages: ['walk'], requestedBy: 'test' });
  assert.equal(preview.state, 'done', JSON.stringify(preview));
  publisher.close();
  const verifying = await open(ws, store, { data: DATA, verifyExisting: true });
  try {
    store.reset();
    const expect = { preview: preview.siteRelease };
    const published = await verifying.publish({ pages: ['walk'], requestedBy: 'test', expect });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    assert.equal(store.counts.head, 0, 'no head-first shortcut');
    assert.equal(store.counts.get, file.byteLength, 'the existing object is read back');
    assert.equal(store.counts.put, 0, 'and none of its bytes is sent');
  } finally {
    verifying.close();
  }
});

test('an object skipped by its size that is gone after the commit is reported as RELEASE_OBJECT_MISSING', async () => {
  const file = mp3Of(64 * 1024);
  const key = `media/${sha(file)}.mp3`;
  const store = countingStore();
  const { ws, publisher } = await walkSite(store, file);
  const preview = await publisher.preview({ pages: ['walk'], requestedBy: 'test' });
  assert.equal(preview.state, 'done', JSON.stringify(preview));
  publisher.close();
  // The store answers the first head of the file and has lost it by the next one (after the commit).
  let heads = 0;
  const losing = { ...store, head: async (k) => (k === key && ++heads > 1 ? { status: 'missing' } : store.head(k)) };
  const reporting = await open(ws, losing, { data: DATA });
  try {
    const expect = { preview: preview.siteRelease };
    const published = await reporting.publish({ pages: ['walk'], requestedBy: 'test', expect });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    assert.match(published.message, new RegExp(`RELEASE_OBJECT_MISSING: .*${key}`));
    assert.deepEqual(published.objectWarnings, [{ code: 'RELEASE_OBJECT_MISSING', keys: [key] }]);
  } finally {
    reporting.close();
  }
});

test('a failed check after the commit is reported, and the committed publish is still its result', async () => {
  const file = mp3Of(64 * 1024);
  const key = `media/${sha(file)}.mp3`;
  const store = countingStore();
  const { ws, publisher } = await walkSite(store, file);
  const preview = await publisher.preview({ pages: ['walk'], requestedBy: 'test' });
  assert.equal(preview.state, 'done', JSON.stringify(preview));
  publisher.close();
  let heads = 0;
  const failing = async (k) => {
    if (k === key && ++heads > 1) throw new Error('store unreachable');
    return store.head(k);
  };
  const reporting = await open(ws, { ...store, head: failing }, { data: DATA });
  try {
    const expect = { preview: preview.siteRelease };
    const published = await reporting.publish({ pages: ['walk'], requestedBy: 'test', expect });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    assert.match(published.message, /RELEASE_OBJECT_RECHECK_FAILED: .*store unreachable/);
    assert.ok((await live(store)).cr.entries['/walk'], 'live has the page');
  } finally {
    reporting.close();
  }
});

// A live site whose home page has an image, with new code prepared and the migration preview built.
async function migrationSite() {
  const store = countingStore();
  const site = await setup({ store });
  assert.equal((await site.publisher.publish({ pages: ['home'], requestedBy: 'test' })).state, 'committed');
  await editFile(site.ws, 'styles/styles.css', (text) => `${text}\n/* new code */\n`);
  commitCode(site.ws, 'new code');
  const code = (await site.publisher.prepareCode({ requestedBy: 'test' })).codeRelease;
  store.reset();
  const rebuilt = await site.publisher.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  assert.equal(rebuilt.state, 'done', JSON.stringify(rebuilt));
  const image = (await live(store)).cr.entries['/'].media[0];
  assert.match(image, /^media\//);
  return { ...site, store, rebuilt, image };
}

test('a migration commit copies no shared media and sends none of their bytes', async () => {
  const { store, publisher, rebuilt } = await migrationSite();
  try {
    assert.equal(store.counts.put, 0, 'the migration preview sent no media bytes');
    const released = await publisher.commitMigration({ preview: rebuilt.siteRelease, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(released.state), JSON.stringify(released));
    assert.equal(store.counts.put, 0, 'the commit sent no media bytes');
    assert.deepEqual(
      mediaKeys(store).filter((key) => key.startsWith('preview/')),
      [],
      'no preview copies',
    );
  } finally {
    publisher.close();
  }
});

for (const [name, change] of [
  ['missing', () => ({ status: 'missing' })],
  ['other bytes of the same size', (found) => ({ ...found, body: Buffer.from(found.body).fill(0x41, 0, 1) })],
]) {
  test(`a migration commit refuses a shared media object that is ${name}; live is unchanged`, async () => {
    const { ws, store, publisher, rebuilt, image } = await migrationSite();
    publisher.close();
    const broken = {
      ...store,
      get: async (key) => {
        const found = await store.get(key);
        return key === image && found.status === 'ok' ? change(found) : found;
      },
    };
    const committing = await open(ws, broken);
    try {
      const before = await readJson(store, 'refs/live.json');
      const refused = await committing
        .commitMigration({ preview: rebuilt.siteRelease, requestedBy: 'test' })
        .catch((error) => ({ state: 'threw', message: error.message }));
      assert.ok(!['committed', 'done'].includes(refused.state), JSON.stringify(refused));
      assert.match(refused.message, /missing from the store|holds a missing or unexpected record/);
      assert.deepEqual(await readJson(store, 'refs/live.json'), before, 'live is unchanged');
    } finally {
      committing.close();
    }
  });
}

test('a preview refuses a copy of live whose shared media object is missing; the preview is unchanged', async () => {
  const store = countingStore();
  const { ws, publisher } = await setup({ store });
  assert.equal((await publisher.publish({ pages: ['home'], requestedBy: 'test' })).state, 'committed');
  publisher.close();
  const image = (await live(store)).cr.entries['/'].media[0];
  const hide = (key, found) => (key === image ? { status: 'missing' } : found);
  const losing = {
    ...store,
    get: async (key) => hide(key, await store.get(key)),
    head: async (key) => hide(key, await store.head(key)),
  };
  const previewing = await open(ws, losing);
  try {
    const refused = await previewing.preview({ pages: ['questions'], requestedBy: 'test' });
    assert.notEqual(refused.state, 'done', JSON.stringify(refused));
    assert.match(refused.message, /holds a missing or unexpected record/);
    assert.ok(!refused.message.includes(image), 'no key is told');
    assert.equal((await store.get('refs/preview.json')).status, 'missing', 'no preview was committed');
  } finally {
    previewing.close();
  }
});

test('the check after the commit asks every skipped file: one gone, one whose check fails, both reported', async () => {
  const [gone, failing] = [mp3Of(64 * 1024), mp3Of(65 * 1024)];
  const [goneKey, failingKey] = [`media/${sha(gone)}.mp3`, `media/${sha(failing)}.mp3`];
  const store = countingStore();
  const { ws, publisher } = await walkSite(store, gone, failing);
  const preview = await publisher.preview({ pages: ['walk'], requestedBy: 'test' });
  assert.equal(preview.state, 'done', JSON.stringify(preview));
  publisher.close();
  const heads = new Map();
  const head = async (k) => {
    heads.set(k, (heads.get(k) ?? 0) + 1);
    if (heads.get(k) === 1) return store.head(k);
    if (k === goneKey) return { status: 'missing' };
    if (k === failingKey) throw new Error('store unreachable');
    return store.head(k);
  };
  const reporting = await open(ws, { ...store, head }, { data: DATA, objectConcurrency: 1 });
  try {
    const expect = { preview: preview.siteRelease };
    const published = await reporting.publish({ pages: ['walk'], requestedBy: 'test', expect });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    assert.match(published.message, new RegExp(`RELEASE_OBJECT_MISSING: .*${goneKey}`));
    const failed = new RegExp(`RELEASE_OBJECT_RECHECK_FAILED: .*${failingKey} \\(store unreachable\\)`);
    assert.match(published.message, failed);
    assert.deepEqual(published.objectWarnings, [
      { code: 'RELEASE_OBJECT_MISSING', keys: [goneKey] },
      { code: 'RELEASE_OBJECT_RECHECK_FAILED', keys: [failingKey] },
    ]);
  } finally {
    reporting.close();
  }
});

const KEY_JPG = path.join(REPO, 'test', 'fixtures', 'content', 'f10', 'outside', 'key.jpg');
const QUESTIONS_WITH_KEY =
  '---\nid: questions\npath: /questions\ntitle: Questions\n---\n\n# Q\n\n![A key](./images/key.jpg)\n';

test("a size check never stands in for the digest check of an untrusted preview's kept objects", async () => {
  const store = countingStore();
  const { ws, publisher } = await setup({ store });
  await copyFile(KEY_JPG, path.join(ws, 'content', 'images', 'key.jpg'));
  await writeFile(path.join(ws, 'content', 'help.md'), `${helpPage('Help.')}\n![A key](./images/key.jpg)\n`);
  await writeFile(path.join(ws, 'content', 'questions.md'), QUESTIONS_WITH_KEY);
  assert.equal((await publisher.preview({ pages: ['help', 'questions'], requestedBy: 'test' })).state, 'done');
  publisher.close();
  const image = (await previewEntry(store, '/help')).media[0];
  const before = await readJson(store, 'refs/preview.json');
  // Same size, other bytes, at the shared key; a state database that did not commit the preview (untrusted base).
  const corrupt = async (key) => {
    const found = await store.get(key);
    if (key !== image || found.status !== 'ok') return found;
    return { ...found, body: Buffer.from(found.body).fill(0x41, 0, 1) };
  };
  const other = await open(ws, { ...store, get: corrupt }, { dbPath: dbIn(ws, 'other.sqlite') });
  try {
    const refused = await other.preview({ pages: ['questions'], requestedBy: 'test' });
    assert.notEqual(refused.state, 'done', JSON.stringify(refused));
    assert.match(refused.message, /not the bytes its address names/);
    assert.deepEqual(await readJson(store, 'refs/preview.json'), before, 'the preview is unchanged');
  } finally {
    other.close();
  }
});

test('verifyExisting on S3 with MD5 ETags reads the object (no 304 shortcut) and sends nothing', async () => {
  forgetContentEtags();
  const file = mp3Of(64 * 1024);
  const key = `media/${sha(file)}.mp3`;
  const fake = fakeS3({ md5Etags: true });
  const store = createS3Store(fake.options);
  const { ws, publisher } = await walkSite(store, file);
  const preview = await publisher.preview({ pages: ['walk'], requestedBy: 'test' });
  assert.equal(preview.state, 'done', JSON.stringify(preview));
  publisher.close();
  const verifying = await open(ws, store, { data: DATA, verifyExisting: true });
  try {
    const mark = fake.state.log.length;
    const expect = { preview: preview.siteRelease };
    const published = await verifying.publish({ pages: ['walk'], requestedBy: 'test', expect });
    assert.equal(published.state, 'committed', JSON.stringify(published));
    const requests = fake.state.log.slice(mark).filter((entry) => entry.key.endsWith(key));
    assert.deepEqual(
      requests.map(({ method, status }) => `${method} ${status}`),
      ['GET 200'],
      'one full read of the file',
    );
  } finally {
    verifying.close();
  }
});

test('verifyExisting refuses other bytes at once; a later conditional read cannot accept them', async () => {
  const file = mp3Of(4096);
  const key = `media/${sha(file)}.mp3`;
  const memory = createMemoryStore();
  const other = Buffer.from(file).fill(0x41, 0, 1);
  await memory.putCreateOnly(key, other, 'audio/mpeg');
  // A store whose conditional read claims the expected bytes although a full read shows others.
  const lying = { ...memory, getIfNoneMatch: async () => ({ status: 'not_modified' }) };
  const session = createUploadSession(lying, new Set([key]), { verifyExisting: true });
  await assert.rejects(session.put(key, file, 'audio/mpeg'), /already holds different bytes/);
  assert.equal(session.verified(key, `sha256:${sha(file)}`), false);
});

// The CLI prints a committed publish's page URLs after the commit: a store that fails then (the outage a recheck
// reports) leaves them out with a note instead of turning the committed publish into a failure exit.
test('page URLs after a commit are best-effort: a failing store read leaves a note, never throws', async () => {
  const failed = await committedPageUrls(async () => {
    throw new Error('store unreachable');
  });
  assert.deepEqual(failed.urls, []);
  assert.match(failed.note, /could not be read \(store unreachable\); the commit stands/);
  assert.deepEqual(await committedPageUrls(async () => ['http://x/walk']), { urls: ['http://x/walk'] });
});

// A migration's check of a shared object: verifyExisting reads it, so a cached ETag (a 304) cannot prove it.
test('migration with verifyExisting reads a shared object: a warmed ETag cache cannot prove other bytes', async () => {
  forgetContentEtags();
  const file = mp3Of(4096);
  const key = `media/${sha(file)}.mp3`;
  const digest = `sha256:${sha(file)}`;
  const memory = createMemoryStore();
  await memory.putCreateOnly(key, Buffer.from(file).fill(0x41, 0, 1), 'audio/mpeg');
  rememberContentEtag(digest, file);
  // A store whose conditional read claims the expected bytes although a full read shows others.
  const lying = { ...memory, getIfNoneMatch: async () => ({ status: 'not_modified' }) };
  const check = requireSharedObject(lying, { key, digest }, { verifyExisting: true });
  await assert.rejects(check, /already holds different bytes/);
  forgetContentEtags();
});

// A trusted base may have kept a shared key by its size only: reusing it never counts as digest verification.
test('a trusted base: its preview/ copy counts as verified, its shared media key does not', () => {
  const file = mp3Of(1024);
  const digest = `sha256:${sha(file)}`;
  const shared = `media/${sha(file)}.mp3`;
  const copy = `preview/bodies/${sha(file)}.html`;
  const session = createUploadSession(createMemoryStore());
  const trusted = new Set([shared, copy]);
  assert.equal(trustObject(shared, digest, session, trusted), true, 'reused without a check');
  assert.equal(session.verified(shared, digest), false, 'not counted as verified');
  assert.equal(trustObject(copy, digest, session, trusted), true);
  assert.equal(session.verified(copy, digest), true);
  assert.equal(trustObject('media/other.mp3', digest, session, trusted), false);
});

// The dashboard (and every runContentOperation caller) lists the recheck's findings with the other warnings.
test('post-commit recheck findings become operation warnings, one per code', () => {
  const objectWarnings = [
    { code: 'RELEASE_OBJECT_MISSING', keys: ['media/a.mp3'] },
    { code: 'RELEASE_OBJECT_RECHECK_FAILED', keys: ['media/b.mp3', 'media/c.mp3'] },
  ];
  const lines = objectWarningLines({ objectWarnings });
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^RELEASE_OBJECT_MISSING: .*media\/a\.mp3.*503/);
  assert.match(lines[1], /^RELEASE_OBJECT_RECHECK_FAILED: .*media\/b\.mp3, media\/c\.mp3.*could not be checked/);
  assert.deepEqual(objectWarningLines({}), []);
});

// A store holding other bytes at `key` whose conditional read claims the expected ones (a 304), with the expected
// bytes' ETag warmed: only a full read and SHA-256 comparison can tell.
async function lyingStoreWith(key, file) {
  forgetContentEtags();
  const memory = createMemoryStore();
  await memory.putCreateOnly(key, Buffer.from(file).fill(0x41, 0, 1), 'audio/mpeg');
  rememberContentEtag(`sha256:${sha(file)}`, file);
  return { ...memory, getIfNoneMatch: async () => ({ status: 'not_modified' }) };
}

test('verifyExisting: an untrusted base kept entry is read back, a warmed ETag cannot prove other bytes', async () => {
  const file = mp3Of(4096);
  const key = `media/${sha(file)}.mp3`;
  const body = Buffer.from('<main>kept</main>');
  const bodyDigest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  const store = await lyingStoreWith(key, file);
  await store.putCreateOnly(`preview/${blobKey(bodyDigest)}`, body, 'text/html');
  const kept = [{ path: '/walk', entry: { page_id: 'walk', body: bodyDigest, media: [key], metadata: {} } }];
  const forEachBounded = async (items, fn) => {
    for (const item of items) await fn(item);
  };
  const checks = (verifyExisting) =>
    previewChecks({ store }, { forEachBounded, previewRecorded: () => false, verifyExisting });
  await assert.rejects(checks(true).verifyKept(kept, createUploadSession(store)), /not the bytes its address names/);
  // Without verify mode the ETag shortcut stands, as for every content-addressed check (stored-bytes.ts).
  await checks(false).verifyKept(kept, createUploadSession(store));
  forgetContentEtags();
});

test('verifyExisting: migration of an older preview/media entry reads the live object, never a 304', async () => {
  const file = mp3Of(4096);
  const key = `media/${sha(file)}.mp3`;
  const store = await lyingStoreWith(key, file);
  const object = { key, digest: `sha256:${sha(file)}` };
  const copy = copyPreviewObjectToLive(store, object, new Set([key]), { verifyExisting: true });
  await assert.rejects(copy, /already holds different bytes/);
  forgetContentEtags();
});

const inOrder = async (items, fn) => {
  for (const item of items) await fn(item);
};

test('verifyExisting: shared media a trusted base kept is read back; its preview/ copies stay trusted', async () => {
  const file = mp3Of(4096);
  const key = `media/${sha(file)}.mp3`;
  const bodyDigest = `sha256:${sha(Buffer.from('<main>kept</main>'))}`;
  const store = await lyingStoreWith(key, file);
  const kept = [{ path: '/walk', entry: { page_id: 'walk', body: bodyDigest, media: [key], metadata: {} } }];
  const checks = (verifyExisting) =>
    previewChecks({ store }, { forEachBounded: inOrder, previewRecorded: () => true, verifyExisting });
  // The body under preview/ is not in the store: only the shared media key is checked in verify mode.
  await assert.rejects(checks(true).verifyKept(kept, createUploadSession(store), 'sr1'), /not the bytes/);
  await checks(false).verifyKept(kept, createUploadSession(store), 'sr1');
  const references = new Set([key, `preview/${blobKey(bodyDigest)}`]);
  assert.deepEqual([...checks(true).trustedBaseObjects('sr1', references)], [`preview/${blobKey(bodyDigest)}`]);
  assert.equal(checks(false).trustedBaseObjects('sr1', references), references);
  forgetContentEtags();
});

test('verifyExisting: shared media of a copy of live is read back; same-size other bytes are refused', async () => {
  const file = mp3Of(4096);
  const key = `media/${sha(file)}.mp3`;
  const store = await lyingStoreWith(key, file);
  const object = { key, digest: `sha256:${sha(file)}` };
  const copies = (verifyExisting) => previewCopies({ store, readRecord: null }, { verifyExisting });
  await assert.rejects(copies(true).requireLiveMedia(object, createUploadSession(store)), /not the bytes/);
  await copies(false).requireLiveMedia(object, createUploadSession(store));
  forgetContentEtags();
});

// A store where another writer creates `key` with other bytes just before this create-only PUT, and whose
// conditional read claims the expected bytes (a 304): only a full read and SHA-256 comparison can tell.
function racingStore(key, other) {
  const memory = createMemoryStore();
  return {
    ...memory,
    getIfNoneMatch: async () => ({ status: 'not_modified' }),
    async putCreateOnly(at, bytes, contentType) {
      if (at !== key) return memory.putCreateOnly(at, bytes, contentType);
      await memory.putCreateOnly(at, other, contentType);
      return { status: 'exists' };
    },
  };
}

test('verifyExisting: an object another writer created meanwhile is read back, never taken from a 304', async () => {
  const file = mp3Of(4096);
  const key = `media/${sha(file)}.mp3`;
  const other = Buffer.from(file).fill(0x41, 0, 1);
  for (const expected of [new Set(), new Set([key])]) {
    const session = createUploadSession(racingStore(key, other), expected, { verifyExisting: true });
    await assert.rejects(session.put(key, file, 'audio/mpeg'), /does not hold the bytes|different bytes/);
  }
  const store = racingStore(key, other);
  await store.putCreateOnly(`preview/${key}`, file, 'audio/mpeg');
  const copy = copyPreviewObjectToLive(store, { key, digest: `sha256:${sha(file)}` }, new Set(), {
    verifyExisting: true,
  });
  await assert.rejects(copy, /does not hold the bytes/);
  forgetContentEtags();
});
