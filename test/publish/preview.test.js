// Preview channel (releases contract §3.4).
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, helpPage, live, makeWorkspace, open, questionsPage, readJson, setup, writeContent, writes } from './helpers.js';

after(cleanupAll);

async function previewState(store) {
  const ref = await readJson(store, 'refs/preview.json');
  const sr = await readJson(store, `preview/site-releases/${ref.site_release}.json`);
  const cr = await readJson(store, `preview/content-releases/${sr.content_release}.json`);
  return { ref, sr, cr };
}

const writtenKeys = (store, from) => writes(store, from).map(([, key]) => key);

test('preview requires an initialized live site', async () => {
  const ws = await makeWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  const result = await publisher.preview({});
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_NOT_INITIALIZED');
  assert.deepEqual(store.keys(), []);
  assert.equal((await publisher.status()).preview, null);
  publisher.close();
});

const FIRST_PREVIEW = 'first preview: refs/preview.json generation 1 (create-only), live untouched, bodies in preview/';

test(FIRST_PREVIEW, async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions'] });
  const liveBefore = await store.get('refs/live.json');
  const liveState = await live(store);
  // Drafts: questions edited, help never published.
  await writeContent(ws, 'questions.md', questionsPage('Draft answer.'));
  await writeContent(ws, 'help.md', helpPage('Draft help.'));

  const mark = store.log.length;
  const result = await publisher.preview({ requestedBy: 'owner' });
  assert.equal(result.kind, 'preview');
  assert.equal(result.state, 'done', 'no invalidation: done immediately');
  assert.equal(result.generation, 1);

  const keys = writtenKeys(store, mark);
  assert.ok(keys.length > 0);
  // Media keys are shared by both channels (contract §2): stored is not public; live lists decide (§2.1).
  const isMedia = (key) => /^media\/[0-9a-f]{64}\.[a-z0-9]+$/.test(key);
  for (const key of keys) assert.ok(key.startsWith('preview/') || key === 'refs/preview.json' || isMedia(key), key);
  const refWrites = writes(store, mark).filter(([, key]) => key === 'refs/preview.json');
  assert.deepEqual(refWrites.map(([op]) => op), ['putCreateOnly'], 'first preview creates the reference');
  const liveAfter = await store.get('refs/live.json');
  assert.deepEqual(liveAfter.body, liveBefore.body);
  assert.equal(liveAfter.token, liveBefore.token);

  const { ref, sr, cr } = await previewState(store);
  assert.deepEqual(
    { schema: ref.schema, channel: ref.channel, generation: ref.generation, site_release: ref.site_release, operation: ref.operation },
    { schema: 'site-ref/1', channel: 'preview', generation: 1, site_release: result.siteRelease, operation: result.operationId },
  );
  assert.equal(sr.parent, null);
  assert.equal(sr.code_release, liveState.sr.code_release, 'code release shared with live');
  assert.equal(sr.operation.kind, 'preview');
  assert.deepEqual(sr.operation.pages, ['help', 'home', 'questions'], 'default: every page without errors');
  assert.deepEqual(Object.keys(cr.entries).sort(), ['/', '/help', '/questions']);

  // Unchanged live page: same body digest; its body copied into preview/, its media keys shared as they are.
  const home = cr.entries['/'];
  const liveHome = liveState.cr.entries['/'];
  assert.equal(home.body, liveHome.body);
  assert.deepEqual(home.media, liveHome.media);
  for (const key of home.media) {
    assert.equal((await store.get(`preview/${key}`)).status, 'missing', `no copy of ${key}`);
  }
  for (const key of [`preview/blobs/sha256/${home.body.slice(7)}`]) {
    const copy = await store.get(key);
    const original = await store.get(key.replace(/^preview\//, ''));
    assert.equal(copy.status, 'ok', key);
    assert.deepEqual(copy.body, original.body);
    assert.equal(copy.contentType, original.contentType);
  }
  // Drafts are in the preview only.
  assert.notEqual(cr.entries['/questions'].body, liveState.cr.entries['/questions'].body);
  assert.ok((await store.get(`preview/blobs/sha256/${cr.entries['/questions'].body.slice(7)}`)).status === 'ok');
  assert.equal((await store.get(`blobs/sha256/${cr.entries['/questions'].body.slice(7)}`)).status, 'missing', 'draft body not under blobs/');
  assert.equal((await store.get(`blobs/sha256/${cr.entries['/help'].body.slice(7)}`)).status, 'missing');
  for (const entry of Object.values(cr.entries)) {
    for (const key of entry.media) assert.match(key, /^media\/[0-9a-f]{64}\.jpg$/);
  }
  assert.deepEqual(await live(store), liveState, 'live state unchanged');

  const status = await publisher.status();
  assert.deepEqual(status.preview, {
    generation: 1,
    site_release: result.siteRelease,
    content_release: sr.content_release,
    code_release: sr.code_release,
    committed_at: ref.committed_at,
  });
  assert.equal(status.live.generation, liveState.ref.generation);
  assert.equal(status.operations.at(-1).state, 'done');
  assert.deepEqual(publisher.history(result.operationId).map((h) => h.state), ['requested', 'prepared', 'commit_pending', 'committed', 'done']);
  assert.deepEqual(publisher.invalidations(result.operationId), [], 'no purge rows');
  assert.equal(publisher.purgeLog().filter((p) => p.urls.includes('/help')).length, 0);

  // Second preview: generation 2, parented on the first, CAS with If-Match.
  await writeContent(ws, 'help.md', helpPage('Draft help, take two.'));
  const mark2 = store.log.length;
  const second = await publisher.preview({ pages: ['help'] });
  assert.equal(second.state, 'done');
  assert.equal(second.generation, 2);
  assert.deepEqual(writes(store, mark2).filter(([, key]) => key === 'refs/preview.json').map(([op]) => op), ['putIfMatch']);
  const next = await previewState(store);
  assert.equal(next.sr.parent, result.siteRelease);
  assert.deepEqual(Object.keys(next.cr.entries).sort(), ['/', '/help', '/questions']);
  // Preview-preserve: explicit pages replace only those pages; the unpublished questions edit of
  // the first preview is kept (before: other pages came from live, which dropped preview edits).
  assert.equal(next.cr.entries['/questions'].body, cr.entries['/questions'].body, 'explicit pages: other preview entries are kept');
  assert.notEqual(next.cr.entries['/questions'].body, liveState.cr.entries['/questions'].body);
  publisher.close();
});

test('a live operation never touches preview/ or refs/preview.json', async () => {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home'] });
  await publisher.preview({});
  const previewRef = await store.get('refs/preview.json');
  await writeContent(ws, 'questions.md', questionsPage('Live edit.'));
  const mark = store.log.length;
  assert.equal((await publisher.publish({ pages: ['questions'] })).state, 'committed');
  assert.equal((await publisher.unpublish({ pages: ['questions'] })).state, 'committed');
  await publisher.runInvalidations({ wait: true });
  for (const [op, key] of store.log.slice(mark)) {
    assert.ok(!key.startsWith('preview/') && key !== 'refs/preview.json', `${op} ${key}`);
  }
  assert.deepEqual((await store.get('refs/preview.json')).token, previewRef.token);
  publisher.close();
});

test('preview selection: explicit pages must be valid; the default leaves out pages with errors', async () => {
  const { ws, store, publisher } = await setup();
  await writeContent(ws, 'help.md', helpPage('Broken').replace('# Help', '## Help'));
  const mark = store.log.length;
  const invalid = await publisher.preview({ pages: ['help'] });
  assert.equal(invalid.state, 'failed');
  assert.equal(invalid.code, 'PUBLISH_CONTENT_INVALID');
  assert.ok(invalid.diagnostics.some((d) => d.code === 'CONTENT_H1_COUNT'));
  assert.equal((await publisher.preview({ pages: ['nope'] })).code, 'PUBLISH_PAGE_NOT_FOUND');
  assert.equal(writes(store, mark).length, 0);

  const result = await publisher.preview({});
  assert.equal(result.state, 'done');
  assert.match(result.message, /left out of the preview: help/);
  const { cr } = await previewState(store);
  assert.deepEqual(Object.keys(cr.entries).sort(), ['/', '/questions']);
  publisher.close();
});

test('lost preview CAS (another preview committed first) rebases onto the new preview reference', async () => {
  const { ws, store, publisher: other } = await setup();
  await other.preview({});
  let raced = false;
  const publisher = await open(ws, store, {
    dbPath: `${ws}/.foliwake/second.sqlite`,
    hooks: {
      beforeCas: async () => {
        if (raced) return;
        raced = true;
        await writeContent(ws, 'questions.md', questionsPage('Racing preview.'));
        assert.equal((await other.preview({})).state, 'done');
      },
    },
  });
  // This preview's own content release is new, so only its upload has its bytes.
  await writeContent(ws, 'questions.md', questionsPage('Losing preview.'));
  const mark = store.log.length;
  const result = await publisher.preview({});
  const operationLog = store.log.slice(mark);
  assert.equal(result.state, 'done');
  assert.equal(result.generation, 3);
  const { ref, sr } = await previewState(store);
  assert.equal(ref.site_release, result.siteRelease);
  // The rebase (between the lost CAS and the last one) reuses its content release: the size gate measures it
  // without reading it from the store.
  const isPreviewCas = ([op, key]) => op === 'putIfMatch' && key === 'refs/preview.json';
  const casAt = operationLog.flatMap((request, i) => (isPreviewCas(request) ? [i] : []));
  const rebaseLog = operationLog.slice(casAt.at(-2), casAt.at(-1));
  const contentReleaseKey = `preview/content-releases/${sr.content_release}.json`;
  const reads = rebaseLog.filter(([op, key]) => op === 'get' && key === contentReleaseKey);
  assert.equal(reads.length, 0, 'no read of the reused content release');
  const racing = (await other.status()).preview;
  assert.notEqual(racing, null);
  assert.ok(publisher.history(result.operationId).some((h) => h.state === 'rebasing'));
  // Parent is the racing preview (generation 2), not the one read at the start.
  const parent = await readJson(store, `preview/site-releases/${sr.parent}.json`);
  assert.equal(parent.operation.kind, 'preview');
  assert.notEqual(sr.parent, null);
  publisher.close();
  other.close();
});

test('lost preview CAS found by recovery after a restart: the rebase reads no content release again', async () => {
  const { ws, store, publisher: other } = await setup();
  await other.preview({});
  const dbPath = `${ws}/.foliwake/second.sqlite`;
  let armed = true;
  const stopBeforeCas = async () => {
    if (!armed) return;
    armed = false;
    throw new Error('stopped before the CAS');
  };
  const stopped = await open(ws, store, { dbPath, hooks: { beforeCas: stopBeforeCas } });
  // This preview's own content release is new, so only its upload had its bytes.
  await writeContent(ws, 'questions.md', questionsPage('Preview stopped before its CAS.'));
  await assert.rejects(stopped.preview({}), /stopped before the CAS/);
  stopped.close();
  await writeContent(ws, 'questions.md', questionsPage('Racing preview.'));
  assert.equal((await other.preview({})).state, 'done');
  const restarted = await open(ws, store, { dbPath });
  const mark = store.log.length;
  const [recovered] = (await restarted.recover()).operations;
  const recoveryLog = store.log.slice(mark);
  assert.equal(recovered.state, 'done', JSON.stringify(recovered));
  assert.ok(restarted.history(recovered.operationId).some((h) => h.state === 'rebasing'));
  const { ref, sr } = await previewState(store);
  assert.equal(ref.site_release, recovered.siteRelease);
  // The size gate measures the reused content release from the size saved with the intent.
  const contentReleaseKey = `preview/content-releases/${sr.content_release}.json`;
  const reads = recoveryLog.filter(([op, key]) => op === 'get' && key === contentReleaseKey);
  assert.equal(reads.length, 0, 'no read of the reused content release');
  restarted.close();
  other.close();
});

test('recovery: an ambiguous preview CAS whose outcome cannot be read is resolved by recover()', async () => {
  for (const scenario of ['applied', 'not-applied']) {
    const store = createMemoryStore();
    let armed = false;
    const { ws, publisher } = await setup({ store, hooks: { beforeCas: async () => armed && armFaults() } });
    const armFaults = () => {
      armed = false;
      store.injectFault({ op: 'putIfMatch', key: 'refs/preview.json', when: scenario === 'applied' ? 'after' : 'before', kind: 'ambiguous' });
      store.injectFault({ op: 'get', key: 'refs/preview.json', when: 'before', kind: 'unavailable' });
    };
    await publisher.preview({}); // generation 1 exists → next CAS is putIfMatch
    await writeContent(ws, 'questions.md', questionsPage(`Ambiguous ${scenario}.`));
    armed = true;
    const pending = await publisher.preview({});
    assert.equal(pending.state, 'commit_unknown', scenario);
    assert.equal(pending.code, 'PUBLISH_COMMIT_UNKNOWN');
    publisher.close();

    const fresh = await open(ws, store);
    const liveBefore = await store.get('refs/live.json');
    const report = await fresh.recover();
    const op = report.operations.find((o) => o.operationId === pending.operationId);
    assert.equal(op.state, 'done', scenario);
    assert.equal(op.generation, 2);
    const { ref, cr } = await previewState(store);
    assert.equal(ref.operation, pending.operationId);
    assert.equal(ref.generation, 2);
    assert.ok(cr.entries['/questions']);
    assert.equal((await store.get('refs/live.json')).token, liveBefore.token, 'recovery never writes live for a preview');
    fresh.close();
  }
});

test('recovery: an ambiguous first preview (create-only) is resolved without a duplicate reference', async () => {
  const store = createMemoryStore();
  let armed = false;
  const { ws, publisher } = await setup({
    store,
    hooks: {
      beforeCas: async (intent) => {
        if (!armed || intent.channel !== 'preview') return;
        armed = false;
        store.injectFault({ op: 'putCreateOnly', key: 'refs/preview.json', when: 'after', kind: 'ambiguous' });
        store.injectFault({ op: 'get', key: 'refs/preview.json', when: 'before', kind: 'unavailable' });
      },
    },
  });
  armed = true;
  const pending = await publisher.preview({});
  assert.equal(pending.state, 'commit_unknown');
  publisher.close();
  const fresh = await open(ws, store);
  const report = await fresh.recover();
  assert.equal(report.operations.find((o) => o.operationId === pending.operationId).state, 'done');
  assert.equal((await previewState(store)).ref.generation, 1);
  fresh.close();
});
