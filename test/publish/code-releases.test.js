// Code releases (contract §6.2, §6.3, §6.6–§6.8, §6.10):
// prepare ≠ promote, content preservation, code/code and content/code races,
// recovery, rollback barrier and code-only rollback.
import assert from 'node:assert/strict';
import { rename } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { codeReleaseId } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, live, makeWorkspace, open, questionsPage, readJson, writeContent } from './helpers.js';

after(cleanupAll);

class Crash extends Error {}

const liveCas = (store, from = 0) => store.log.slice(from).filter(([op, key]) => op === 'putIfMatch' && key === 'refs/live.json').length;
const writesSince = (store, from) =>
  store.log
    .slice(from)
    .filter(([op]) => op === 'putCreateOnly' || op === 'putIfMatch')
    .map(([, key]) => key);

/** Commits a CSS-only change in `ws` and prepares it. */
async function prepareVariant(publisher, ws, label) {
  await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* ${label} */\n`);
  const sha = commitCode(ws, label);
  const result = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(result.state, 'done', JSON.stringify(result));
  assert.equal(result.sourceRevision, `git:${sha}`);
  return { ...result, sha };
}

/**
 * Two operators on one store (own git workspace + SQLite each). A's next CAS is
 * preceded once by `interleave()`; A is initialized and has published pages.
 */
async function pair({ hooksA = {} } = {}) {
  const store = createMemoryStore();
  const wsA = await makeWorkspace();
  const wsB = await makeWorkspace();
  let interleave = null;
  const A = await open(wsA, store, {
    hooks: {
      ...hooksA,
      beforeCas: async (intent) => {
        const fn = interleave;
        interleave = null;
        if (fn) await fn();
        if (hooksA.beforeCas) await hooksA.beforeCas(intent);
      },
    },
  });
  const init = await A.init({});
  assert.equal(init.state, 'committed');
  assert.equal((await A.publish({ pages: ['home', 'questions', 'help'] })).state, 'committed');
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  return { store, wsA, wsB, A, B, c0: init.codeRelease, setInterleave: (fn) => (interleave = fn) };
}

const close = (...publishers) => publishers.forEach((p) => p.close());

/** Uploads a hand-made code release derived from `baseCd` (bypassing prepare's validation). */
async function craftCode(store, baseCd, { htmlContract = 2, dropComponent = null } = {}) {
  const base = await readJson(store, `code-releases/${baseCd}.json`);
  const files = new Map();
  for (const file of Object.keys(base.files)) files.set(file, (await store.get(`code/${baseCd}/${file}`)).body);
  const shell = JSON.parse(files.get('shell.json'));
  shell.html_contract = htmlContract;
  files.set('shell.json', canonicalBytes(shell));
  const descriptor = JSON.parse(files.get('components/components.json'));
  descriptor.htmlContract = htmlContract;
  if (dropComponent) delete descriptor.components[dropComponent];
  files.set('components/components.json', Buffer.from(JSON.stringify(descriptor, null, 2)));
  const record = { ...base, html_contract: htmlContract, files: {} };
  for (const [file, bytes] of files) record.files[file] = digestBytes(bytes);
  const id = codeReleaseId(record);
  for (const [file, bytes] of files) await store.putCreateOnly(`code/${id}/${file}`, bytes);
  await store.putCreateOnly(`code-releases/${id}.json`, canonicalBytes(record));
  const sha = 'f'.repeat(40);
  await store.putCreateOnly(
    `code-provenance/${id}/${sha}.json`,
    canonicalBytes({ schema: 'code-provenance/1', code_release: id, source_revision: `git:${sha}` }),
  );
  return { id, sourceRevision: `git:${sha}` };
}

/** Commits (contentRecord, codeId) to live directly, as another tool would (migration fixture). */
async function forceLive(store, { contentRecord, codeId, htmlContract }) {
  const current = await store.get('refs/live.json');
  const ref = JSON.parse(current.body);
  const crId = `cr_${digestBytes(canonicalBytes(contentRecord)).slice(7)}`;
  await store.putCreateOnly(`content-releases/${crId}.json`, canonicalBytes(contentRecord));
  const srId = `sr_${'e'.repeat(32)}`;
  await store.putCreateOnly(
    `site-releases/${srId}.json`,
    canonicalBytes({
      schema: 'site-release/1',
      site: 'local',
      content_release: crId,
      code_release: codeId,
      html_contract: htmlContract,
      parent: ref.site_release,
      operation: { id: 'op_migration', kind: 'code_release', pages: [] },
      created_at: '2026-10-18T00:00:00.000Z',
    }),
  );
  const next = { ...ref, generation: ref.generation + 1, site_release: srId, operation: 'op_migration' };
  assert.equal((await store.putIfMatch('refs/live.json', canonicalBytes(next), current.token)).status, 'ok');
}

// ------------------------------------------------------------------ prepare

test('prepareCode: immutable artifact + provenance; live/preview refs byte-identical and never touched', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store);
  await publisher.init({});
  await publisher.publish({ pages: ['home', 'questions'] });
  assert.equal((await publisher.preview({})).state, 'done');
  const before = { live: await store.get('refs/live.json'), preview: await store.get('refs/preview.json') };
  const mark = store.log.length;

  const prepared = await prepareVariant(publisher, ws, 'C1');
  assert.equal(prepared.kind, 'code_prepare');
  assert.equal(prepared.created, true);
  assert.match(prepared.codeRelease, /^cd_[0-9a-f]{64}$/);

  const touched = store.log.slice(mark).filter(([, key]) => key.startsWith('refs/') || key.startsWith('branches/'));
  assert.deepEqual(touched, [], 'prepare neither reads nor writes refs/** or branches/**');
  for (const channel of ['live', 'preview']) {
    const now = await store.get(`refs/${channel}.json`);
    assert.deepEqual(now.body, before[channel].body, `${channel} ref bytes unchanged`);
    assert.equal(now.token, before[channel].token, `${channel} ref not rewritten`);
  }
  const written = writesSince(store, mark);
  assert.ok(written.every((key) => key.startsWith(`code/${prepared.codeRelease}/`) || key === `code-releases/${prepared.codeRelease}.json` || key === `code-provenance/${prepared.codeRelease}/${prepared.sha}.json`), written.join(', '));
  assert.deepEqual(await readJson(store, `code-provenance/${prepared.codeRelease}/${prepared.sha}.json`), {
    schema: 'code-provenance/1',
    code_release: prepared.codeRelease,
    source_revision: `git:${prepared.sha}`,
  });
  const record = await readJson(store, `code-releases/${prepared.codeRelease}.json`);
  assert.equal(record.source_revision, undefined, 'provenance is not inside the code record');

  const op = (await publisher.status()).operations.find((o) => o.operation_id === prepared.operationId);
  assert.equal(op.kind, 'code_prepare');
  assert.equal(op.state, 'done');
  assert.equal(op.source_revision, `git:${prepared.sha}`);
  assert.equal(op.code_release, prepared.codeRelease);
  publisher.close();
});

test('identical artifacts from two commits share one code ID with two provenance records; promotion needs the SHA', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store);
  await publisher.init({});
  const first = await prepareVariant(publisher, ws, 'same');
  const secondSha = commitCode(ws, 'empty commit, same tree');
  const second = await publisher.prepareCode({});
  assert.equal(second.codeRelease, first.codeRelease);
  assert.equal(second.created, false);
  assert.equal(second.sourceRevision, `git:${secondSha}`);
  assert.ok((await store.get(`code-provenance/${first.codeRelease}/${first.sha}.json`)).status === 'ok');
  assert.ok((await store.get(`code-provenance/${first.codeRelease}/${secondSha}.json`)).status === 'ok');

  const ambiguous = await publisher.promoteCode({ codeRelease: first.codeRelease });
  assert.equal(ambiguous.state, 'failed');
  assert.equal(ambiguous.code, 'CODE_PROVENANCE_AMBIGUOUS');
  const unknown = await publisher.promoteCode({ codeRelease: first.codeRelease, sourceRevision: 'a'.repeat(40) });
  assert.equal(unknown.code, 'CODE_PROVENANCE_UNKNOWN');
  const promoted = await publisher.promoteCode({ codeRelease: first.codeRelease, sourceRevision: secondSha });
  assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
  assert.equal((await live(store)).sr.source_revision, `git:${secondSha}`);
  publisher.close();
});

test('promoteCode with a SHA known only from the store record (another publisher prepared it)', async () => {
  const store = createMemoryStore();
  const wsA = await makeWorkspace();
  const wsB = await makeWorkspace();
  const A = await open(wsA, store);
  await A.init({});
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  const prepared = await prepareVariant(B, wsB, 'from B');
  assert.equal((await A.promoteCode({ codeRelease: prepared.codeRelease })).code, 'CODE_PROVENANCE_UNKNOWN');
  const ok = await A.promoteCode({ codeRelease: prepared.codeRelease, sourceRevision: `git:${prepared.sha}` });
  assert.equal(ok.state, 'committed');
  assert.equal(ok.sourceRevision, `git:${prepared.sha}`);
  close(A, B);
});

// ------------------------------------------------------------------ promote

test('promoteCode: new site release keeps the live content release and every body; parses no Markdown; all HTML purged', async () => {
  let snapshots = 0;
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store, { hooks: { afterSnapshot: () => snapshots++, afterPin: () => snapshots++ } });
  const init = await publisher.init({});
  await publisher.publish({ pages: ['home', 'questions', 'help'] });
  const before = await live(store);
  const prepared = await prepareVariant(publisher, ws, 'C1');
  assert.equal((await live(store)).ref.generation, before.ref.generation, 'prepare did not change live');

  snapshots = 0;
  await rename(path.join(ws, 'content'), path.join(ws, 'content-away')); // content/ unreadable during promote
  const purgeMark = publisher.purgeLog().length;
  const mark = store.log.length;
  const result = await publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
  await rename(path.join(ws, 'content-away'), path.join(ws, 'content'));
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.equal(result.kind, 'code_release');
  assert.equal(result.codeRelease, prepared.codeRelease);
  assert.equal(result.sourceRevision, `git:${prepared.sha}`);
  assert.equal(snapshots, 0, 'no content snapshot was pinned or rendered');

  const after = await live(store);
  assert.equal(after.ref.generation, before.ref.generation + 1);
  assert.equal(after.sr.content_release, before.sr.content_release, 'same content release ID');
  assert.deepEqual(after.cr, before.cr, 'every entry (body digests included) unchanged');
  assert.equal(after.sr.code_release, prepared.codeRelease);
  assert.equal(after.sr.parent, before.ref.site_release);
  assert.equal(after.sr.operation.kind, 'code_release');
  assert.equal(after.sr.source_revision, `git:${prepared.sha}`);
  const written = writesSince(store, mark);
  // The eligibility index gains the promoted code id: its code shard, then its root, then the release and the
  // CAS. No media shard, no head record, and nothing after the CAS.
  const pieceKey = (digest) => `eligibility/sha256/${digest.slice('sha256:'.length)}`;
  const root = await readJson(store, pieceKey(after.sr.eligibility.root));
  const expected = [
    pieceKey(root.sets.code.shards[0]),
    pieceKey(after.sr.eligibility.root),
    `site-releases/${after.ref.site_release}.json`,
    'refs/live.json',
  ];
  assert.deepEqual(written, expected, 'no body, media, content or code written; the index before the release');
  const purges = publisher.purgeLog().slice(purgeMark);
  assert.ok(purges.length >= 1 && purges.every((p) => p.allHtml === true));

  // Old HTML keeps resolving inside its own immutable release.
  const oldRecord = await readJson(store, `code-releases/${init.codeRelease}.json`);
  for (const [file, digest] of Object.entries(oldRecord.files)) {
    const object = await store.get(`code/${init.codeRelease}/${file}`);
    assert.equal(object.status, 'ok', file);
    assert.equal(digestBytes(object.body), digest, file);
  }
  const op = (await publisher.status()).operations.find((o) => o.operation_id === result.operationId);
  assert.equal(op.source_revision, `git:${prepared.sha}`);
  assert.equal((await publisher.status()).live.source_revision, `git:${prepared.sha}`);

  const again = await publisher.promoteCode({ codeRelease: prepared.codeRelease });
  assert.equal(again.state, 'noop');
  publisher.close();
});

test('promoteCode refuses unprepared or malformed IDs and requires an initialized site', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store);
  const prepared = await publisher.prepareCode({});
  assert.equal((await publisher.promoteCode({ codeRelease: prepared.codeRelease })).code, 'PUBLISH_NOT_INITIALIZED');
  await publisher.init({});
  assert.equal((await publisher.promoteCode({ codeRelease: 'cd_123' })).code, 'PUBLISH_BAD_REQUEST');
  const missing = await publisher.promoteCode({ codeRelease: `cd_${'0'.repeat(64)}`, sourceRevision: 'b'.repeat(40) });
  assert.equal(missing.code, 'CODE_PROVENANCE_UNKNOWN');
  publisher.close();
});

test('a tampered prepared artifact is rejected before live changes (CODE_RELEASE_INVALID / NOT_PREPARED)', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store);
  const init = await publisher.init({});
  const crafted = await craftCode(store, init.codeRelease);
  // Missing record: provenance exists but the code record does not.
  const ghost = `cd_${'1'.repeat(64)}`;
  await store.putCreateOnly(`code-provenance/${ghost}/${'f'.repeat(40)}.json`, canonicalBytes({ schema: 'code-provenance/1', code_release: ghost, source_revision: `git:${'f'.repeat(40)}` }));
  assert.equal((await publisher.promoteCode({ codeRelease: ghost, sourceRevision: 'f'.repeat(40) })).code, 'CODE_RELEASE_NOT_PREPARED');
  // Digest mismatch: a record whose listed digest differs from the stored bytes.
  const base = await readJson(store, `code-releases/${init.codeRelease}.json`);
  const bad = { ...base, files: { ...base.files, 'styles/styles.css': digestBytes(Buffer.from('tampered')) } };
  const badId = codeReleaseId(bad);
  for (const file of Object.keys(base.files)) await store.putCreateOnly(`code/${badId}/${file}`, (await store.get(`code/${init.codeRelease}/${file}`)).body);
  await store.putCreateOnly(`code-releases/${badId}.json`, canonicalBytes(bad));
  await store.putCreateOnly(`code-provenance/${badId}/${'f'.repeat(40)}.json`, canonicalBytes({ schema: 'code-provenance/1', code_release: badId, source_revision: `git:${'f'.repeat(40)}` }));
  const invalid = await publisher.promoteCode({ codeRelease: badId, sourceRevision: 'f'.repeat(40) });
  assert.equal(invalid.code, 'CODE_RELEASE_INVALID');
  assert.match(invalid.message, /styles\/styles\.css does not match its digest/);
  // Crafted release is identical in contract → compatible (sanity check of the fixture).
  assert.equal((await publisher.promoteCode({ codeRelease: crafted.id, sourceRevision: crafted.sourceRevision })).state, 'committed');
  publisher.close();
});

test('incompatible promotion (another html_contract, or a used component undeclared) is rejected; nothing written', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store);
  const init = await publisher.init({});
  await publisher.publish({ pages: ['home', 'questions'] });
  const older = await craftCode(store, init.codeRelease, { htmlContract: 1 });
  const noAccordion = await craftCode(store, init.codeRelease, { dropComponent: 'accordion' });
  const before = await live(store);
  for (const [crafted, pattern] of [
    [older, /html_contract 2.*supports 1/],
    [noAccordion, /accordion/],
  ]) {
    const mark = store.log.length;
    const result = await publisher.promoteCode({ codeRelease: crafted.id, sourceRevision: crafted.sourceRevision });
    assert.equal(result.state, 'failed');
    assert.equal(result.code, 'INCOMPATIBLE_HTML_CONTRACT');
    assert.match(result.message, pattern);
    assert.deepEqual(writesSince(store, mark), [], 'nothing written');
  }
  assert.deepEqual((await live(store)).ref, before.ref);
  publisher.close();
});

// ------------------------------------------------------------------ races (§6.3 code/code fixture)

test('code/code race C1 vs C2: C2 commits first, C1 conflicts; C2 and current content stay live', async () => {
  const r = await pair();
  const c1 = await prepareVariant(r.A, r.wsA, 'C1');
  const c2 = await prepareVariant(r.B, r.wsB, 'C2');
  assert.notEqual(c1.codeRelease, c2.codeRelease);
  const before = await live(r.store);
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.promoteCode({ codeRelease: c2.codeRelease });
  });
  const aResult = await r.A.promoteCode({ codeRelease: c1.codeRelease });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'conflict');
  assert.equal(aResult.code, 'PUBLISH_CONFLICT');
  assert.match(aResult.message, new RegExp(c2.codeRelease));
  const now = await live(r.store);
  assert.equal(now.ref.site_release, bResult.siteRelease);
  assert.equal(now.sr.code_release, c2.codeRelease);
  assert.equal(now.sr.content_release, before.sr.content_release);
  close(r.A, r.B);
});

test('code/code race, both targeting C2: the loser is a no-op (single lost CAS, no retry)', async () => {
  const r = await pair();
  const a = await prepareVariant(r.A, r.wsA, 'C2');
  const b = await prepareVariant(r.B, r.wsB, 'C2');
  assert.equal(a.codeRelease, b.codeRelease, 'same bytes → same code ID');
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.promoteCode({ codeRelease: b.codeRelease });
  });
  const mark = r.store.log.length;
  const aResult = await r.A.promoteCode({ codeRelease: a.codeRelease });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'noop');
  assert.equal(liveCas(r.store, mark), 2, "B's CAS plus A's one lost CAS");
  assert.equal((await live(r.store)).ref.site_release, bResult.siteRelease);
  assert.equal(r.A.invalidations(aResult.operationId).length, 0, 'loser does not take over the winner’s purge');
  close(r.A, r.B);
});

test('code promotion vs content-only intervening commit: rebases onto the new content and keeps it', async () => {
  const r = await pair();
  const c1 = await prepareVariant(r.A, r.wsA, 'C1');
  await writeContent(r.wsB, 'questions.md', questionsPage('B content edit.'));
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.publish({ pages: ['questions'] });
    // The checkout moves on meanwhile; the pinned target must not follow it.
    await editFile(r.wsA, 'styles/styles.css', (t) => `${t}\n/* later commit */\n`);
    commitCode(r.wsA, 'later');
  });
  const aResult = await r.A.promoteCode({ codeRelease: c1.codeRelease });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'committed', JSON.stringify(aResult));
  const now = await live(r.store);
  assert.equal(now.sr.parent, bResult.siteRelease, 'new site release parented on the content commit');
  const bSr = await readJson(r.store, `site-releases/${bResult.siteRelease}.json`);
  assert.equal(now.sr.content_release, bSr.content_release, "B's content is kept");
  assert.equal(now.sr.code_release, c1.codeRelease, 'pinned target, not the later checkout');
  assert.equal(now.sr.source_revision, `git:${c1.sha}`);
  assert.deepEqual(
    r.A.history(aResult.operationId).map((h) => h.state),
    ['requested', 'prepared', 'commit_pending', 'rebasing', 'prepared', 'commit_pending', 'committed', 'invalidation_pending'],
  );
  close(r.A, r.B);
});

test('content publish vs code promotion: the content operation rebases and preserves the newer code', async () => {
  const r = await pair();
  const c1 = await prepareVariant(r.B, r.wsB, 'C1');
  await writeContent(r.wsA, 'questions.md', questionsPage('A content edit.'));
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.promoteCode({ codeRelease: c1.codeRelease });
  });
  const aResult = await r.A.publish({ pages: ['questions'] });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'committed');
  const now = await live(r.store);
  assert.equal(now.sr.code_release, c1.codeRelease, 'newer code kept');
  assert.equal(now.sr.parent, bResult.siteRelease);
  assert.match((await r.store.get(`blobs/sha256/${now.cr.entries['/questions'].body.slice(7)}`)).body.toString(), /A content edit/);
  close(r.A, r.B);
});

test('rollback barrier: a code promotion whose base predates a committed rollback ends superseded', async () => {
  const r = await pair();
  const c1 = await prepareVariant(r.A, r.wsA, 'C1');
  assert.equal((await r.A.promoteCode({ codeRelease: c1.codeRelease })).state, 'committed');
  const c2 = await prepareVariant(r.A, r.wsA, 'C2');
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.rollbackCode({ to: r.c0 });
  });
  const aResult = await r.A.promoteCode({ codeRelease: c2.codeRelease });
  assert.equal(bResult.state, 'committed', JSON.stringify(bResult));
  assert.equal(aResult.state, 'superseded');
  assert.equal(aResult.code, 'PUBLISH_SUPERSEDED');
  assert.equal((await live(r.store)).sr.code_release, r.c0, 'the rollback is not undone');
  close(r.A, r.B);
});

test('ambiguous successful code CAS is recovered as committed without a second publication', async () => {
  const r = await pair();
  const c1 = await prepareVariant(r.A, r.wsA, 'C1');
  const before = await live(r.store);
  // The CAS applies but the response is lost, and the first read-back fails too.
  r.setInterleave(async () => {
    r.store.injectFault({ op: 'putIfMatch', key: 'refs/live.json', when: 'after', kind: 'ambiguous' });
    r.store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable' });
  });
  const mark = r.store.log.length;
  const first = await r.A.promoteCode({ codeRelease: c1.codeRelease });
  assert.equal(first.state, 'commit_unknown');
  assert.equal(first.code, 'PUBLISH_COMMIT_UNKNOWN');
  const report = await r.A.recover();
  assert.equal(report.operations.length, 1);
  assert.equal(report.operations[0].operationId, first.operationId);
  assert.ok(['committed', 'done'].includes(report.operations[0].state));
  assert.equal(liveCas(r.store, mark), 1, 'exactly one CAS');
  const now = await live(r.store);
  assert.equal(now.ref.generation, before.ref.generation + 1);
  assert.equal(now.ref.operation, first.operationId);
  assert.equal(now.sr.code_release, c1.codeRelease);
  assert.ok(r.A.invalidations(first.operationId).some((row) => row.all_html === 1));
  close(r.A, r.B);
});

test('crash after the code CAS, before the SQLite write: a fresh publisher recovers it (no second CAS)', async () => {
  let armed = false;
  const r = await pair({
    hooksA: {
      afterCas: async () => {
        if (armed) {
          armed = false;
          throw new Crash('crash after CAS');
        }
      },
    },
  });
  const c1 = await prepareVariant(r.A, r.wsA, 'C1');
  armed = true;
  const mark = r.store.log.length;
  await assert.rejects(r.A.promoteCode({ codeRelease: c1.codeRelease }), Crash);
  r.A.close();
  assert.equal((await live(r.store)).sr.code_release, c1.codeRelease, 'live already moved');
  const fresh = await open(r.wsA, r.store);
  const report = await fresh.recover();
  const op = report.operations.find((o) => o.kind === 'code_release');
  assert.ok(['committed', 'done'].includes(op.state), JSON.stringify(report));
  assert.equal(liveCas(r.store, mark), 1);
  const status = (await fresh.status()).operations.find((o) => o.operation_id === op.operationId);
  assert.equal(status.source_revision, `git:${c1.sha}`);
  assert.ok(fresh.invalidations(op.operationId).every((row) => row.all_html === 1));
  close(fresh, r.B);
});

test('code promotion rebases are bounded (content keeps moving) → PUBLISH_REBASE_LIMIT', async () => {
  let n = 0;
  let B = null;
  let wsB = null;
  const r = await pair({
    hooksA: {
      beforeCas: async () => {
        if (!B) return;
        n++;
        await writeContent(wsB, 'questions.md', questionsPage(`B edit ${n}.`));
        await B.publish({ pages: ['questions'] });
      },
    },
  });
  const c1 = await prepareVariant(r.A, r.wsA, 'C1');
  B = r.B;
  wsB = r.wsB;
  const result = await r.A.promoteCode({ codeRelease: c1.codeRelease });
  B = null;
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_REBASE_LIMIT');
  assert.equal(n, 4, 'initial attempt plus 3 rebases');
  assert.equal((await live(r.store)).sr.code_release, r.c0);
  close(r.A, r.B);
});

// ------------------------------------------------------------------ code-only rollback (§6.10)

test('rollbackCode: earlier live code again, current content preserved, new generation, all HTML', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store);
  const init = await publisher.init({});
  const published = await publisher.publish({ pages: ['home', 'questions'] });
  const c1 = await prepareVariant(publisher, ws, 'C1');
  await publisher.promoteCode({ codeRelease: c1.codeRelease });
  await writeContent(ws, 'questions.md', questionsPage('Content C after code C1.'));
  assert.equal((await publisher.publish({ pages: ['questions'] })).state, 'committed');
  const before = await live(store);
  const c2 = await prepareVariant(publisher, ws, 'C2'); // prepared, never live

  assert.equal((await publisher.rollbackCode({ to: c2.codeRelease })).code, 'PUBLISH_ROLLBACK_TARGET_UNKNOWN');
  assert.equal((await publisher.rollbackCode({ to: 'sr_x' })).code, 'PUBLISH_BAD_REQUEST');
  assert.equal((await publisher.rollbackCode({ to: c1.codeRelease })).state, 'noop');

  const purgeMark = publisher.purgeLog().length;
  const result = await publisher.rollbackCode({ to: init.codeRelease, requestedBy: 'test' });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.equal(result.kind, 'rollback_code');
  const now = await live(store);
  assert.equal(now.ref.generation, before.ref.generation + 1, 'a new transition, not a pointer back');
  assert.equal(now.sr.code_release, init.codeRelease);
  assert.equal(now.sr.content_release, before.sr.content_release, 'content C stays live');
  assert.deepEqual(now.cr, before.cr);
  assert.equal(now.sr.operation.kind, 'rollback_code');
  assert.equal(now.sr.parent, before.ref.site_release);
  assert.equal(now.sr.rollback_to, published.siteRelease, 'newest committed site release that had that code');
  assert.equal(now.sr.source_revision, init.sourceRevision);
  assert.ok(publisher.purgeLog().slice(purgeMark).every((p) => p.allHtml === true));
  publisher.close();
});

test('rollbackCode never rebases: a stale base ends superseded and live keeps the newer commit', async () => {
  const r = await pair();
  const c1 = await prepareVariant(r.A, r.wsA, 'C1');
  assert.equal((await r.A.promoteCode({ codeRelease: c1.codeRelease })).state, 'committed');
  await writeContent(r.wsB, 'questions.md', questionsPage('Concurrent content.'));
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.publish({ pages: ['questions'] });
  });
  const aResult = await r.A.rollbackCode({ to: r.c0 });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'superseded');
  assert.equal(aResult.code, 'PUBLISH_SUPERSEDED');
  const now = await live(r.store);
  assert.equal(now.ref.site_release, bResult.siteRelease);
  assert.equal(now.sr.code_release, c1.codeRelease);
  close(r.A, r.B);
});

test('incompatible code rollback / promotion after a contract migration is rejected; nothing written', async () => {
  const store = createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store);
  const init = await publisher.init({});
  const c1 = await prepareVariant(publisher, ws, 'C1');
  // Live moves to another html_contract (content + code), outside this publisher.
  const other = await craftCode(store, init.codeRelease, { htmlContract: 3 });
  await forceLive(store, { contentRecord: { schema: 'content-release/1', html_contract: 3, entries: {} }, codeId: other.id, htmlContract: 3 });
  const before = await live(store);
  for (const run of [() => publisher.rollbackCode({ to: init.codeRelease }), () => publisher.promoteCode({ codeRelease: c1.codeRelease })]) {
    const mark = store.log.length;
    const result = await run();
    assert.equal(result.state, 'failed');
    assert.equal(result.code, 'INCOMPATIBLE_HTML_CONTRACT');
    assert.deepEqual(writesSince(store, mark), []);
  }
  assert.deepEqual((await live(store)).ref, before.ref);
  publisher.close();
});
