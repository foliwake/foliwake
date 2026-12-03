// Frontend main → production:
// ordered code promotion (PromoteRequest.sequence, site-release code_sequence),
// content preservation under a concurrent content publication, rollback that
// keeps newer content and the ordering mark, incompatible code refused,
// preview content never published, and the cache refresh / pending-refresh
// recovery of a promotion. Real publisher, memory store, git workspaces.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';

import { createVarnishPurger } from '../../dist/cdn/varnish.js';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { codeReleaseId } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, editFile, fakeClock, live, makeWorkspace, open, questionsPage, readJson, writeContent } from './helpers.js';

after(cleanupAll);

async function prepareVariant(publisher, ws, label) {
  await editFile(ws, 'styles/styles.css', (t) => `${t}\n/* ${label} */\n`);
  const sha = commitCode(ws, label);
  const result = await publisher.prepareCode({ rev: sha, requestedBy: 'test' });
  assert.equal(result.state, 'done', JSON.stringify(result));
  return { cd: result.codeRelease, sha };
}

async function site(options = {}) {
  const store = options.store ?? createMemoryStore();
  const ws = await makeWorkspace();
  const publisher = await open(ws, store, options);
  const init = await publisher.init({});
  assert.ok(['committed', 'done'].includes(init.state), JSON.stringify(init));
  const published = await publisher.publish({ pages: ['home', 'questions', 'help'] });
  assert.ok(['committed', 'done'].includes(published.state), JSON.stringify(published));
  return { store, ws, publisher, c0: init.codeRelease };
}

const ok = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

test('ordered promotion: a delayed older run cannot roll production back; the result records the previous release', async () => {
  const { store, ws, publisher, c0 } = await site();
  const a = await prepareVariant(publisher, ws, 'main A');
  const b = await prepareVariant(publisher, ws, 'main B');
  const before = await live(store);
  const promotedB = await publisher.promoteCode({ codeRelease: b.cd, sourceRevision: b.sha, sequence: 11 });
  ok(promotedB);
  assert.equal(promotedB.previousCodeRelease, c0);
  assert.equal(promotedB.previousSiteRelease, before.ref.site_release);
  assert.equal(promotedB.deploySequence, 11);
  assert.equal(promotedB.sourceRevision, `git:${b.sha}`);
  const afterB = await live(store);
  assert.equal(afterB.sr.code_sequence, 11);
  assert.equal(afterB.sr.content_release, before.sr.content_release, 'content kept');

  const liveBytes = (await store.get('refs/live.json')).body;
  const stale = await publisher.promoteCode({ codeRelease: a.cd, sourceRevision: a.sha, sequence: 10 });
  assert.equal(stale.state, 'superseded');
  assert.equal(stale.code, 'PUBLISH_SUPERSEDED');
  assert.match(stale.message, /sequence 11.*sequence 10/);
  assert.deepEqual((await store.get('refs/live.json')).body, liveBytes, 'live unchanged');
  // A re-run of the newest deployment is a noop; another code with the same sequence is refused.
  assert.equal((await publisher.promoteCode({ codeRelease: b.cd, sourceRevision: b.sha, sequence: 11 })).state, 'noop');
  assert.equal((await publisher.promoteCode({ codeRelease: a.cd, sourceRevision: a.sha, sequence: 11 })).state, 'superseded');
  // A newer run deploys.
  ok(await publisher.promoteCode({ codeRelease: a.cd, sourceRevision: a.sha, sequence: 12 }));
  assert.equal((await live(store)).sr.code_release, a.cd);
  publisher.close();
});

test('a newer deployment of the code already live records its sequence (no older run can slip in afterwards)', async () => {
  const { store, ws, publisher } = await site();
  const a = await prepareVariant(publisher, ws, 'A');
  const b = await prepareVariant(publisher, ws, 'B');
  ok(await publisher.promoteCode({ codeRelease: a.cd, sourceRevision: a.sha, sequence: 10 }));
  // main is reset to A's code (run 12) while run 11 (B) is delayed.
  const again = await publisher.promoteCode({ codeRelease: a.cd, sourceRevision: a.sha, sequence: 12 });
  ok(again);
  const now = await live(store);
  assert.equal(now.sr.code_release, a.cd);
  assert.equal(now.sr.code_sequence, 12);
  assert.equal((await publisher.promoteCode({ codeRelease: b.cd, sourceRevision: b.sha, sequence: 11 })).state, 'superseded');
  assert.equal((await live(store)).sr.code_release, a.cd);
  publisher.close();
});

test('a concurrent content publication during the promotion CAS is kept (rebase onto the new content)', async () => {
  const store = createMemoryStore();
  let interleave = null;
  const wsA = await makeWorkspace();
  const A = await open(wsA, store, {
    hooks: {
      beforeCas: async () => {
        const fn = interleave;
        interleave = null;
        if (fn) await fn();
      },
    },
  });
  ok(await A.init({}));
  ok(await A.publish({ pages: ['home', 'questions', 'help'] }));
  const wsB = await makeWorkspace();
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  const code = await prepareVariant(A, wsA, 'deploy during publication');
  let publishedByB = null;
  interleave = async () => {
    await writeContent(wsB, 'questions.md', questionsPage('Published while the code was being promoted.'));
    publishedByB = await B.publish({ pages: ['questions'] });
    ok(publishedByB);
  };
  const promoted = await A.promoteCode({ codeRelease: code.cd, sourceRevision: code.sha, sequence: 21 });
  ok(promoted);
  assert.ok(publishedByB, 'the publication ran inside the promotion, before its CAS');
  const now = await live(store);
  assert.equal(now.sr.code_release, code.cd);
  assert.equal(now.sr.code_sequence, 21);
  // The promotion lost its first CAS and was rebased onto B's publication:
  // its parent is B's release and it carries B's content release unchanged.
  assert.equal(now.sr.parent, publishedByB.siteRelease);
  const bRelease = await readJson(store, `site-releases/${publishedByB.siteRelease}.json`);
  assert.equal(bRelease.operation.kind, 'content_publish');
  assert.equal(now.sr.content_release, bRelease.content_release, 'the newer publication is not lost');
  const bContent = await readJson(store, `content-releases/${bRelease.content_release}.json`);
  assert.deepEqual(now.cr.entries['/questions'], bContent.entries['/questions']);
  A.close();
  B.close();
});

test('rollback restores the previous frontend, keeps newer content and the ordering mark', async () => {
  const { store, ws, publisher, c0 } = await site();
  const b = await prepareVariant(publisher, ws, 'bad deploy');
  ok(await publisher.promoteCode({ codeRelease: b.cd, sourceRevision: b.sha, sequence: 30 }));
  // Content is published after the deployment.
  await writeContent(ws, 'questions.md', questionsPage('Newer content after the deploy.'));
  ok(await publisher.publish({ pages: ['questions'] }));
  const contentAfter = (await live(store)).sr.content_release;
  const rolled = await publisher.rollbackCode({ to: c0 });
  ok(rolled);
  assert.equal(rolled.previousCodeRelease, b.cd);
  const now = await live(store);
  assert.equal(now.sr.code_release, c0, 'previous frontend restored');
  assert.equal(now.sr.content_release, contentAfter, 'newer content kept');
  assert.equal(now.sr.code_sequence, 30, 'ordering mark carried forward');
  // A re-run (or delayed run) of the rolled-back deployment does not re-promote it.
  const rerun = await publisher.promoteCode({ codeRelease: b.cd, sourceRevision: b.sha, sequence: 30 });
  assert.equal(rerun.state, 'superseded');
  assert.equal((await live(store)).sr.code_release, c0);
  // The next main deployment is accepted.
  const fix = await prepareVariant(publisher, ws, 'fix');
  ok(await publisher.promoteCode({ codeRelease: fix.cd, sourceRevision: fix.sha, sequence: 31 }));
  assert.equal((await live(store)).sr.content_release, contentAfter);
  publisher.close();
});

test('incompatible code is refused with an actionable error; live and preview are unchanged; preview content stays unpublished', async () => {
  const { store, ws, publisher } = await site();
  // An unpublished preview draft.
  await writeContent(ws, 'questions.md', questionsPage('Preview draft, not published.'));
  assert.equal((await publisher.preview({ pages: ['questions'] })).state, 'done');
  const before = { live: (await store.get('refs/live.json')).body, preview: (await store.get('refs/preview.json')).body };
  const liveContent = (await live(store)).sr.content_release;

  // Code without the accordion component that live content uses.
  const base = await readJson(store, `code-releases/${(await live(store)).sr.code_release}.json`);
  const files = new Map();
  for (const file of Object.keys(base.files)) files.set(file, (await store.get(`code/${(await live(store)).sr.code_release}/${file}`)).body);
  const descriptor = JSON.parse(files.get('components/components.json'));
  delete descriptor.components.accordion;
  files.set('components/components.json', Buffer.from(JSON.stringify(descriptor, null, 2)));
  const record = { ...base, files: {} };
  for (const [file, bytes] of files) record.files[file] = digestBytes(bytes);
  const id = codeReleaseId(record);
  for (const [file, bytes] of files) await store.putCreateOnly(`code/${id}/${file}`, bytes);
  await store.putCreateOnly(`code-releases/${id}.json`, canonicalBytes(record));
  const sha = 'e'.repeat(40);
  await store.putCreateOnly(`code-provenance/${id}/${sha}.json`, canonicalBytes({ schema: 'code-provenance/1', code_release: id, source_revision: `git:${sha}` }));

  const refused = await publisher.promoteCode({ codeRelease: id, sourceRevision: sha, sequence: 40 });
  assert.equal(refused.state, 'failed');
  assert.equal(refused.code, 'INCOMPATIBLE_HTML_CONTRACT');
  assert.match(refused.message, /accordion.*live is unchanged/);
  assert.deepEqual((await store.get('refs/live.json')).body, before.live);
  assert.deepEqual((await store.get('refs/preview.json')).body, before.preview);

  // A compatible deployment changes code only: the preview draft is still not live.
  const good = await prepareVariant(publisher, ws, 'compatible');
  ok(await publisher.promoteCode({ codeRelease: good.cd, sourceRevision: good.sha, sequence: 41 }));
  assert.equal((await live(store)).sr.content_release, liveContent, 'preview content was not published');
  assert.deepEqual((await store.get('refs/preview.json')).body, before.preview);
  publisher.close();
});

test('promotion cache refresh: pending while the cache fails, finished by recovery, never reported done early', async () => {
  const clock = fakeClock();
  const state = { fail: false };
  const calls = [];
  const purger = createVarnishPurger({
    endpoint: 'http://cache.test:8090',
    token: 'test-purge-token-0123456789',
    fetch: async (url, init) => {
      calls.push({ allHtml: init.headers['X-Ban-All-Html'] === '1', failed: state.fail });
      return new Response('', { status: state.fail ? 503 : 200 });
    },
  });
  const { store, ws, publisher } = await site({ purger, now: clock.now, settleDelayMs: 1000 });
  const code = await prepareVariant(publisher, ws, 'refresh');
  state.fail = true;
  const promoted = await publisher.promoteCode({ codeRelease: code.cd, sourceRevision: code.sha, sequence: 50 });
  assert.equal(promoted.state, 'committed', 'committed, refresh not done');
  assert.equal((await live(store)).sr.code_release, code.cd);
  const settled = await publisher.settleInvalidation(promoted.operationId, { timeoutMs: 50 });
  assert.ok(settled.pending > 0, JSON.stringify(settled));
  assert.match(settled.reason, /purge failed|not finished/);
  // The cache recovers; the recovery flow finishes the immediate and the delayed final purge.
  state.fail = false;
  clock.advance(2000);
  await publisher.recover();
  await publisher.runInvalidations({ wait: true, timeoutMs: 1000 });
  const done = await publisher.settleInvalidation(promoted.operationId, { timeoutMs: 1000 });
  assert.equal(done.pending, 0, JSON.stringify(done));
  assert.equal(done.state, 'done');
  assert.ok(calls.some((c) => c.allHtml && !c.failed), 'all HTML purged after the promotion');
  publisher.close();
});
