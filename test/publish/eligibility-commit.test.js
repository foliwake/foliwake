// The eligibility index across the commit point, through the real publisher: an ambiguous CAS (applied or not)
// is recovered with the identical release and root; preview and code rebases build a new root from their new
// parent; a terminal lost CAS (a rollback) leaves its root unnamed; an interrupted index upload commits nothing.
// After each: the head's index equals the independent walk of its chain.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { assertIndexMatchesWalk, readIndex } from '../eligibility-index/store-helpers.js';
import { cleanupAll, commitCode, editFile, live, makeWorkspace, open, readJson, writeContent } from './helpers.js';

after(cleanupAll);

const DATA = { allow: [], maxReleaseBytes: 50 * 1024 * 1024 };

async function audioPage(ws, id) {
  await mkdir(path.join(ws, 'content', 'audio'), { recursive: true });
  const name = randomBytes(4).toString('hex');
  await writeFile(
    path.join(ws, 'content', 'audio', `${name}.mp3`),
    Buffer.concat([Buffer.from('ID3'), randomBytes(48)]),
  );
  await writeContent(
    ws,
    `${id}.md`,
    `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${id}\n\n[a](./audio/${name}.mp3)\n`,
  );
}

const committed = (result) => {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
};

const releaseKeys = (store, prefix = '') => store.keys().filter((key) => key.startsWith(`${prefix}site-releases/`));

/** Two publishers on one store; A runs `interleave` (once) right before its CAS. */
async function race(options = {}) {
  const store = createMemoryStore();
  const wsA = await makeWorkspace();
  const wsB = await makeWorkspace();
  const state = { interleave: null };
  const beforeCas = async () => {
    const fn = state.interleave;
    state.interleave = null;
    if (fn) await fn();
  };
  const A = await open(wsA, store, { hooks: { beforeCas }, data: DATA, ...options });
  committed(await A.init({}));
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite'), data: DATA });
  return { store, wsA, wsB, A, B, state, close: () => (A.close(), B.close()) };
}

/** The memory store, recording the body and token of every CAS of `refs/live.json`. */
function recordingStore() {
  const memory = createMemoryStore();
  const cas = [];
  const store = {
    ...memory,
    kind: memory.kind,
    log: memory.log,
    keys: () => memory.keys(),
    injectFault: (fault) => memory.injectFault(fault),
    clearFaults: () => memory.clearFaults(),
    putIfMatch(key, bytes, token, type) {
      if (key === 'refs/live.json') cas.push({ at: memory.log.length, body: Buffer.from(bytes).toString(), token });
      return memory.putIfMatch(key, bytes, token, type);
    },
  };
  return { store, cas };
}

const indexWritesAfter = (store, at) =>
  store.log.slice(at).filter(([op, key]) => op === 'putCreateOnly' && key.includes('eligibility/'));

for (const applied of [false, true]) {
  const title = `ambiguous CAS (${applied ? 'applied' : 'not applied'}): the identical release and root, nothing after`;
  test(title, async () => {
    const { store, cas } = recordingStore();
    const ws = await makeWorkspace();
    let armed = false;
    const beforeCas = async () => {
      if (!armed) return;
      armed = false;
      const when = applied ? 'after' : 'before';
      store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when, kind: 'ambiguous' });
      store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable' });
    };
    let publisher = await open(ws, store, { hooks: { beforeCas }, data: DATA });
    committed(await publisher.init({}));
    await audioPage(ws, 'a');
    const before = new Set(releaseKeys(store));
    const casMark = cas.length;
    armed = true;
    const unknown = await publisher.publish({ pages: ['a'], requestedBy: 'test' });
    assert.equal(unknown.state, 'commit_unknown', JSON.stringify(unknown));
    store.clearFaults();
    const preparedKey = releaseKeys(store).find((key) => !before.has(key));
    const prepared = await readJson(store, preparedKey);
    publisher.close();
    publisher = await open(ws, store, { data: DATA });
    await publisher.recover();
    const head = await live(store);
    assert.equal(`site-releases/${head.ref.site_release}.json`, preparedKey, 'the identical release');
    assert.deepEqual(head.sr.eligibility, prepared.eligibility, 'the identical field, root included');
    const attempts = cas.slice(casMark);
    assert.equal(attempts.length, applied ? 1 : 2, 'one CAS when it applied; the identical one resent when not');
    for (const attempt of attempts)
      assert.deepEqual([attempt.body, attempt.token], [attempts[0].body, attempts[0].token]);
    assert.deepEqual(indexWritesAfter(store, attempts[0].at), [], 'no index object is written after the first CAS');
    await assertIndexMatchesWalk(store, 'live', head.ref.site_release);
    publisher.close();
  });
}

test('preview rebase: a lost preview CAS builds a new preview root from the new parent', async () => {
  const r = await race();
  await audioPage(r.wsA, 'a');
  await audioPage(r.wsB, 'b');
  r.state.interleave = async () => committed(await r.B.preview({ pages: ['b'], requestedBy: 'test' }));
  const result = committed(await r.A.preview({ pages: ['a'], requestedBy: 'test' }));
  assert.ok(
    r.A.history(result.operationId).some((h) => h.state === 'rebasing'),
    'A rebased',
  );
  const ref = await readJson(r.store, 'refs/preview.json');
  const { sr } = await assertIndexMatchesWalk(r.store, 'preview', ref.site_release);
  const sets = (await readIndex(r.store, 'preview', sr.eligibility.root, sr.site)).sets;
  assert.equal(sets.media.length, 2, "both previews' media");
  r.close();
});

test('code rebase: a promotion that lost its CAS to a publish builds its root from the new parent', async () => {
  const r = await race();
  await editFile(r.wsA, 'styles/styles.css', (text) => `${text}\n/* new */\n`);
  commitCode(r.wsA, 'new code');
  const prepared = await r.A.prepareCode({ requestedBy: 'test' });
  await audioPage(r.wsB, 'b');
  r.state.interleave = async () => committed(await r.B.publish({ pages: ['b'], requestedBy: 'test' }));
  const result = committed(await r.A.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' }));
  assert.ok(
    r.A.history(result.operationId).some((h) => h.state === 'rebasing'),
    'A rebased',
  );
  const head = await live(r.store);
  await assertIndexMatchesWalk(r.store, 'live', head.ref.site_release);
  const sets = (await readIndex(r.store, 'live', head.sr.eligibility.root, head.sr.site)).sets;
  assert.ok(sets.code.includes(prepared.codeRelease));
  assert.equal(sets.media.length, 1, "B's media are kept");
  r.close();
});

test('terminal lost CAS: a superseded rollback is never on the chain; the head stays whole', async () => {
  const r = await race();
  await audioPage(r.wsA, 'a');
  const first = committed(await r.A.publish({ pages: ['a'], requestedBy: 'test' }));
  await audioPage(r.wsA, 'a');
  committed(await r.A.publish({ pages: ['a'], requestedBy: 'test' }));
  await audioPage(r.wsB, 'b');
  const before = new Set(releaseKeys(r.store));
  r.state.interleave = async () => committed(await r.B.publish({ pages: ['b'], requestedBy: 'test' }));
  const result = await r.A.rollback({ to: first.siteRelease, requestedBy: 'test' });
  assert.equal(result.state, 'superseded', JSON.stringify(result));
  const head = await live(r.store);
  await assertIndexMatchesWalk(r.store, 'live', head.ref.site_release);
  const chain = new Set();
  for (let id = head.ref.site_release; id; id = (await readJson(r.store, `site-releases/${id}.json`)).parent) {
    chain.add(`site-releases/${id}.json`);
  }
  const added = releaseKeys(r.store).filter((key) => !before.has(key));
  const kinds = await Promise.all(added.map(async (key) => [key, (await readJson(r.store, key)).operation.kind]));
  const rollback = kinds.find(([, kind]) => kind === 'rollback_full');
  assert.ok(rollback, 'the rollback prepared its release');
  assert.ok(!chain.has(rollback[0]), 'and it never became committed history');
  r.close();
});

/** The memory store whose upload of a root (not a shard) fails once, after `arm()`. */
function rootUploadFails() {
  const memory = createMemoryStore();
  let failed = true;
  const isRoot = (key, bytes) =>
    key.startsWith('eligibility/sha256/') && Buffer.from(bytes).toString().includes('"eligibility-root/1"');
  return {
    ...memory,
    kind: memory.kind,
    log: memory.log,
    keys: () => memory.keys(),
    arm: () => (failed = false),
    async putCreateOnly(key, bytes, type) {
      if (!failed && isRoot(key, bytes)) {
        failed = true;
        throw new StoreError('unavailable', 'the store went away during the root upload');
      }
      return memory.putCreateOnly(key, bytes, type);
    },
  };
}

test('an upload interrupted after the shards, at the root, commits nothing; the next publish is whole', async () => {
  const store = rootUploadFails();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store, { data: DATA });
  committed(await publisher.init({}));
  const before = await live(store);
  await audioPage(ws, 'a');
  const shardsBefore = store.keys().filter((key) => key.startsWith('eligibility/')).length;
  store.arm();
  const failed = await publisher.publish({ pages: ['a'], requestedBy: 'test' }).catch((error) => ({ error }));
  assert.ok(failed.error || !['committed', 'done'].includes(failed.state), JSON.stringify(failed));
  assert.ok(store.keys().filter((key) => key.startsWith('eligibility/')).length > shardsBefore, 'shards were written');
  assert.equal((await live(store)).ref.site_release, before.ref.site_release, 'live is unchanged');
  committed(await publisher.publish({ pages: ['a'], requestedBy: 'test' }));
  const head = await live(store);
  await assertIndexMatchesWalk(store, 'live', head.ref.site_release);
  publisher.close();
});

/** The releases of the committed live chain, by key. */
async function chainKeys(store) {
  const keys = new Set();
  for (
    let id = (await live(store)).ref.site_release;
    id;
    id = (await readJson(store, `site-releases/${id}.json`)).parent
  ) {
    keys.add(`site-releases/${id}.json`);
  }
  return keys;
}

/** After a terminal lost CAS: the head is whole, and the loser's prepared release is not committed history. */
async function assertLoserOrphaned(store, before) {
  const head = await live(store);
  await assertIndexMatchesWalk(store, 'live', head.ref.site_release);
  const chain = await chainKeys(store);
  const added = releaseKeys(store).filter((key) => !before.has(key) && !chain.has(key));
  assert.ok(added.length >= 1, 'the loser prepared a release');
}

test('terminal lost CAS: init conflict, migration commit and unpublish with expect_live superseded', async () => {
  const fresh = createMemoryStore();
  const wsA = await makeWorkspace();
  const wsB = await makeWorkspace();
  const B = await open(wsB, fresh, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite'), data: DATA });
  const beforeCas = async () => committed(await B.init({}));
  const A = await open(wsA, fresh, { hooks: { beforeCas }, data: DATA });
  const beforeInit = new Set(releaseKeys(fresh));
  assert.equal((await A.init({})).state, 'conflict');
  await assertLoserOrphaned(fresh, beforeInit);
  A.close();
  B.close();

  const r = await race();
  await audioPage(r.wsA, 'a');
  committed(await r.A.publish({ pages: ['a'], requestedBy: 'test' }));
  await editFile(r.wsA, 'styles/styles.css', (text) => `${text}\n/* migration */\n`);
  commitCode(r.wsA, 'migration');
  const code = (await r.A.prepareCode({ requestedBy: 'test' })).codeRelease;
  const prepared = committed(await r.A.prepareMigration({ codeRelease: code, requestedBy: 'test' }));
  await audioPage(r.wsB, 'b');
  let before = new Set(releaseKeys(r.store));
  r.state.interleave = async () => committed(await r.B.publish({ pages: ['b'], requestedBy: 'test' }));
  const migration = await r.A.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' });
  assert.equal(migration.state, 'superseded', JSON.stringify(migration));
  await assertLoserOrphaned(r.store, before);

  const expectLive = (await live(r.store)).ref.site_release;
  before = new Set(releaseKeys(r.store));
  await audioPage(r.wsB, 'c');
  r.state.interleave = async () => committed(await r.B.publish({ pages: ['c'], requestedBy: 'test' }));
  const unpublished = await r.A.unpublish({ pages: ['a'], expectLive, requestedBy: 'test' });
  assert.equal(unpublished.state, 'superseded', JSON.stringify(unpublished));
  await assertLoserOrphaned(r.store, before);
  r.close();
});

test('terminal lost CAS: code rollback superseded, migration preview conflict, unpreview refused', async () => {
  const r = await race();
  const first = (await live(r.store)).sr.code_release;
  await editFile(r.wsA, 'styles/styles.css', (text) => `${text}\n/* v2 */\n`);
  commitCode(r.wsA, 'v2');
  const v2 = (await r.A.prepareCode({ requestedBy: 'test' })).codeRelease;
  committed(await r.A.promoteCode({ codeRelease: v2, requestedBy: 'test' }));
  await audioPage(r.wsB, 'b');
  let before = new Set(releaseKeys(r.store));
  r.state.interleave = async () => committed(await r.B.publish({ pages: ['b'], requestedBy: 'test' }));
  const rolled = await r.A.rollbackCode({ to: first, requestedBy: 'test' });
  assert.equal(rolled.state, 'superseded', JSON.stringify(rolled));
  await assertLoserOrphaned(r.store, before);

  r.close();

  // The preview side, on pages both workspaces hold.
  const p = await race();
  committed(await p.A.publish({ pages: ['help'], requestedBy: 'test' }));
  committed(await p.B.preview({ pages: ['help', 'questions'], requestedBy: 'test' }));
  await editFile(p.wsA, 'styles/styles.css', (text) => `${text}\n/* v3 */\n`);
  commitCode(p.wsA, 'v3');
  const v3 = (await p.A.prepareCode({ requestedBy: 'test' })).codeRelease;
  before = new Set(releaseKeys(p.store, 'preview/'));
  let winner = null;
  p.state.interleave = async () =>
    (winner = committed(await p.B.preview({ pages: ['questions'], requestedBy: 'test' })));
  const migration = await p.A.prepareMigration({ codeRelease: v3, requestedBy: 'test' });
  assert.deepEqual([migration.state, migration.code], ['conflict', 'PUBLISH_CONFLICT'], JSON.stringify(migration));
  assert.equal((await readJson(p.store, 'refs/preview.json')).site_release, winner.siteRelease, 'the winner stays');
  await assertPreviewWhole(p.store, before, `migration preview ${JSON.stringify(migration)}`);

  const expectPreview = (await readJson(p.store, 'refs/preview.json')).site_release;
  before = new Set(releaseKeys(p.store, 'preview/'));
  p.state.interleave = async () =>
    (winner = committed(await p.B.preview({ pages: ['questions'], requestedBy: 'test' })));
  const unpreview = await p.A.unpreview({ path: '/questions', expectPreview, requestedBy: 'test' });
  assert.deepEqual(
    [unpreview.state, unpreview.code],
    ['failed', 'PUBLISH_PRECOMMIT_REJECTED'],
    JSON.stringify(unpreview),
  );
  assert.equal((await readJson(p.store, 'refs/preview.json')).site_release, winner.siteRelease, 'the winner stays');
  await assertPreviewWhole(p.store, before, `unpreview ${JSON.stringify(unpreview)}`);
  p.close();
});

/** After a refused preview operation: the preview head is whole, and what the loser prepared is not on its chain. */
async function assertPreviewWhole(store, before, label) {
  const head = (await readJson(store, 'refs/preview.json')).site_release;
  await assertIndexMatchesWalk(store, 'preview', head);
  const chain = new Set();
  for (let id = head; id; id = (await readJson(store, `preview/site-releases/${id}.json`)).parent) {
    chain.add(`preview/site-releases/${id}.json`);
  }
  const added = releaseKeys(store, 'preview/').filter((key) => !before.has(key));
  assert.ok(
    added.some((key) => !chain.has(key)),
    `${label}: prepared a release that never committed`,
  );
}

/** A memory store whose keys in `swapped` answer with another key's bytes (a damaged or substituted read). */
function swappingStore() {
  const memory = createMemoryStore();
  const swapped = new Map();
  const store = {
    ...memory,
    kind: memory.kind,
    log: memory.log,
    keys: () => memory.keys(),
    get: (key, ...rest) => memory.get(swapped.get(key) ?? key, ...rest),
    getStream: (key, ...rest) => memory.getStream(swapped.get(key) ?? key, ...rest),
    head: (key) => memory.head(swapped.get(key) ?? key),
  };
  return { store, swapped };
}

/** The content release key of the current preview: an ordinary preview's, with its preview-only pages. */
async function previewContentKey(store) {
  const preview = await readJson(store, 'refs/preview.json');
  const previewSr = await readJson(store, `preview/site-releases/${preview.site_release}.json`);
  return `preview/content-releases/${previewSr.content_release}.json`;
}

/**
 * Runs `operation` on a second publisher (nothing cached in its process) over the swapped store and checks it
 * stops, reported, with live unchanged.
 */
async function assertStopsReported(store, operation) {
  const { onStoreIntegrityFailure } = await import('@foliwake/versioned-repository/store');
  const before = (await live(store)).ref;
  const wsB = await makeWorkspace();
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite'), data: DATA });
  const reported = [];
  const stop = onStoreIntegrityFailure((s) => reported.push(s));
  let result;
  try {
    result = await operation(B, wsB).catch((error) => error);
  } finally {
    stop();
  }
  assert.ok(!['committed', 'done'].includes(result?.state), JSON.stringify(result?.state ?? String(result)));
  assert.ok(reported.length > 0, 'the record of other bytes is reported');
  assert.deepEqual((await live(store)).ref, before, 'live is unchanged');
  B.close();
}

test('a full rollback whose target content reads back as other bytes stops, reported; live is unchanged', async () => {
  const { store, swapped } = swappingStore();
  const ws = await makeWorkspace();
  const A = await open(ws, store, { data: DATA });
  committed(await A.init({}));
  await audioPage(ws, 'a');
  const first = committed(await A.publish({ pages: ['a'], requestedBy: 'test' }));
  await audioPage(ws, 'p');
  committed(await A.preview({ pages: ['p'], requestedBy: 'test' }));
  await audioPage(ws, 'a');
  committed(await A.publish({ pages: ['a'], requestedBy: 'test' }));
  // The rollback target's live content key answers with the preview's content release.
  const target = await readJson(store, `site-releases/${first.siteRelease}.json`);
  swapped.set(`content-releases/${target.content_release}.json`, await previewContentKey(store));
  await assertStopsReported(store, (B) => B.rollback({ to: first.siteRelease, requestedBy: 'test' }));
  A.close();
});

test('publish and unpublish on a live content record of other bytes stop, reported; live is unchanged', async () => {
  const { store, swapped } = swappingStore();
  const ws = await makeWorkspace();
  const A = await open(ws, store, { data: DATA });
  committed(await A.init({}));
  await audioPage(ws, 'a');
  committed(await A.publish({ pages: ['a'], requestedBy: 'test' }));
  await audioPage(ws, 'p');
  committed(await A.preview({ pages: ['p'], requestedBy: 'test' }));
  // The live content key answers with the preview's content release.
  const head = (await live(store)).sr;
  swapped.set(`content-releases/${head.content_release}.json`, await previewContentKey(store));
  await assertStopsReported(store, async (B, wsB) => {
    await audioPage(wsB, 'b');
    return B.publish({ pages: ['b'], requestedBy: 'test' });
  });
  await assertStopsReported(store, (B) => B.unpublish({ pages: ['a'], requestedBy: 'test' }));
  A.close();
});

test('a migration commit on reviewed content of other bytes stops, reported; live is unchanged', async () => {
  const { store, swapped } = swappingStore();
  const ws = await makeWorkspace();
  const A = await open(ws, store, { data: DATA });
  committed(await A.init({}));
  await audioPage(ws, 'a');
  committed(await A.publish({ pages: ['a'], requestedBy: 'test' }));
  await audioPage(ws, 'p');
  committed(await A.preview({ pages: ['p'], requestedBy: 'test' }));
  const ordinary = await previewContentKey(store);
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* migration */\n`);
  commitCode(ws, 'migration');
  const code = (await A.prepareCode({ requestedBy: 'test' })).codeRelease;
  const prepared = committed(await A.prepareMigration({ codeRelease: code, requestedBy: 'test' }));
  // The reviewed migration's content key answers with the ordinary preview's content release.
  swapped.set(await previewContentKey(store), ordinary);
  await assertStopsReported(store, (B) => B.commitMigration({ preview: prepared.siteRelease, requestedBy: 'test' }));
  A.close();
});

/** A publisher whose next operation stops right before its CAS when `state.stop` is set: an orphaned attempt. */
async function stoppable(ws, store) {
  const state = { stop: false };
  const beforeCas = async () => {
    if (state.stop) throw new Error('stopped before the CAS');
  };
  const publisher = await open(ws, store, { hooks: { beforeCas }, data: DATA });
  return { publisher, state };
}

/** Runs `operation` stopped before its CAS; the one site release it prepared (under `prefix`). */
async function orphanOf(store, state, prefix, operation) {
  const before = new Set(releaseKeys(store, prefix));
  state.stop = true;
  await operation().catch(() => null);
  state.stop = false;
  const added = releaseKeys(store, prefix).filter((key) => !before.has(key));
  assert.equal(added.length, 1, `one orphaned site release: ${added}`);
  return added[0];
}

test('publish on a live site release key answering with an orphaned attempt stops, reported', async () => {
  const { store, swapped } = swappingStore();
  const ws = await makeWorkspace();
  const { publisher: A, state } = await stoppable(ws, store);
  committed(await A.init({}));
  await audioPage(ws, 'a');
  committed(await A.publish({ pages: ['a'], requestedBy: 'test' }));
  await audioPage(ws, 'a');
  const orphan = await orphanOf(store, state, '', () => A.publish({ pages: ['a'], requestedBy: 'test' }));
  // The live site release key answers with the attempt that never committed.
  swapped.set(`site-releases/${(await live(store)).ref.site_release}.json`, orphan);
  await assertStopsReported(store, async (B, wsB) => {
    await audioPage(wsB, 'a');
    return B.publish({ pages: ['a'], requestedBy: 'test' });
  });
  A.close();
});

test('a migration commit on a reviewed key answering with an orphaned preparation stops, reported', async () => {
  const { store, swapped } = swappingStore();
  const ws = await makeWorkspace();
  const { publisher: A, state } = await stoppable(ws, store);
  committed(await A.init({}));
  await audioPage(ws, 'a');
  committed(await A.publish({ pages: ['a'], requestedBy: 'test' }));
  await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* migration */\n`);
  commitCode(ws, 'migration');
  const code = (await A.prepareCode({ requestedBy: 'test' })).codeRelease;
  const reviewed = committed(await A.prepareMigration({ codeRelease: code, requestedBy: 'test' }));
  await audioPage(ws, 'a');
  const prepare = () => A.prepareMigration({ codeRelease: code, requestedBy: 'test' });
  const orphan = await orphanOf(store, state, 'preview/', prepare);
  // The reviewed preview's site release key answers with the preparation that never committed.
  swapped.set(`preview/site-releases/${reviewed.siteRelease}.json`, orphan);
  await assertStopsReported(store, (B) => B.commitMigration({ preview: reviewed.siteRelease, requestedBy: 'test' }));
  A.close();
});
