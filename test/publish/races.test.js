import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, helpPage, live, makeWorkspace, open, questionsPage, writeContent } from './helpers.js';

after(cleanupAll);

// Publisher A whose CAS is preceded (once) by `interleave()`, which runs a
// second operator's operation (own working directory and SQLite) on the same store.
async function race({ before } = {}) {
  const store = createMemoryStore();
  const wsA = await makeWorkspace();
  const wsB = await makeWorkspace();
  let interleave = null;
  const A = await open(wsA, store, {
    hooks: {
      beforeCas: async () => {
        const fn = interleave;
        interleave = null;
        if (fn) await fn();
      },
    },
  });
  assert.equal((await A.init({})).state, 'committed');
  if (before) await before(A);
  const B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  return { store, wsA, wsB, A, B, setInterleave: (fn) => (interleave = fn) };
}

test('6.3-style content/content race on disjoint pages: loser rebases, both survive', async () => {
  const r = await race({ before: (A) => A.publish({ pages: ['questions', 'help'] }) });
  const base = await live(r.store);
  await writeContent(r.wsA, 'questions.md', questionsPage('A edit.'));
  await writeContent(r.wsB, 'help.md', helpPage('B edit.'));
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.publish({ pages: ['help'] });
  });
  const aResult = await r.A.publish({ pages: ['questions'] });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'committed');
  assert.equal(aResult.generation, base.ref.generation + 2);
  const now = await live(r.store);
  assert.equal(now.sr.parent, bResult.siteRelease, 'rebased release has the winner as parent');
  assert.notEqual(now.cr.entries['/help'].body, base.cr.entries['/help'].body, 'B survives');
  assert.notEqual(now.cr.entries['/questions'].body, base.cr.entries['/questions'].body, 'A survives');
  const history = r.A.history(aResult.operationId).map((h) => h.state);
  assert.deepEqual(history, [
    'requested',
    'prepared',
    'commit_pending',
    'rebasing',
    'prepared',
    'commit_pending',
    'committed',
    'invalidation_pending',
  ]);
  r.A.close();
  r.B.close();
});

test('6.4 same-page race: loser ends in PUBLISH_CONFLICT; live keeps the winner', async () => {
  const r = await race({ before: (A) => A.publish({ pages: ['questions'] }) });
  await writeContent(r.wsA, 'questions.md', questionsPage('A version.'));
  await writeContent(r.wsB, 'questions.md', questionsPage('B version.'));
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.publish({ pages: ['questions'] });
  });
  const aResult = await r.A.publish({ pages: ['questions'] });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'conflict');
  assert.equal(aResult.code, 'PUBLISH_CONFLICT');
  assert.match(aResult.message, /questions/);
  assert.equal((await live(r.store)).ref.site_release, bResult.siteRelease);
  r.A.close();
  r.B.close();
});

test('6.4 exception: live already equals the snapshot → no-op without a second CAS', async () => {
  const r = await race({ before: (A) => A.publish({ pages: ['questions'] }) });
  await writeContent(r.wsA, 'questions.md', questionsPage('Same version.'));
  await writeContent(r.wsB, 'questions.md', questionsPage('Same version.'));
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.publish({ pages: ['questions'] });
  });
  const mark = r.store.log.length;
  const aResult = await r.A.publish({ pages: ['questions'] });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'noop');
  const cas = r.store.log.slice(mark).filter(([op]) => op === 'putIfMatch');
  assert.equal(cas.length, 2, "B's CAS plus A's single lost CAS; no retry");
  assert.equal((await live(r.store)).ref.site_release, bResult.siteRelease);
  r.A.close();
  r.B.close();
});

test('AC8: overlapping publish conflicts while a disjoint page survives', async () => {
  const r = await race({ before: (A) => A.publish({ pages: ['questions', 'help', 'home'] }) });
  // A publishes questions + help; B publishes help (overlap) — A must conflict.
  await writeContent(r.wsA, 'questions.md', questionsPage('A q.'));
  await writeContent(r.wsA, 'help.md', helpPage('A help.'));
  await writeContent(r.wsB, 'help.md', helpPage('B help.'));
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.publish({ pages: ['help'] });
  });
  const overlap = await r.A.publish({ pages: ['questions', 'help'] });
  assert.equal(overlap.state, 'conflict');
  assert.equal(overlap.code, 'PUBLISH_CONFLICT');
  const afterOverlap = await live(r.store);
  assert.equal(afterOverlap.ref.site_release, bResult.siteRelease);

  // Disjoint: A publishes questions alone while B publishes home → both survive.
  const { editFile } = await import('./helpers.js');
  await editFile(r.wsB, 'content/index.md', (t) => t.replace('Learn at your own pace', 'Learn faster'));
  r.setInterleave(async () => {
    bResult = await r.B.publish({ pages: ['home'] });
  });
  const disjoint = await r.A.publish({ pages: ['questions'] });
  assert.equal(bResult.state, 'committed');
  assert.equal(disjoint.state, 'committed');
  const final = await live(r.store);
  assert.notEqual(final.cr.entries['/'].body, afterOverlap.cr.entries['/'].body, "B's home survives");
  assert.notEqual(final.cr.entries['/questions'].body, afterOverlap.cr.entries['/questions'].body, "A's questions survives");
  assert.equal(final.cr.entries['/help'].body, afterOverlap.cr.entries['/help'].body, "B's earlier help survives");
  r.A.close();
  r.B.close();
});

test('rebase is bounded: more than 3 lost races → failed PUBLISH_REBASE_LIMIT', async () => {
  const store = createMemoryStore();
  const wsA = await makeWorkspace();
  const wsB = await makeWorkspace();
  let B;
  let n = 0;
  const A = await open(wsA, store, {
    hooks: {
      beforeCas: async () => {
        if (!B) return;
        n++;
        await writeContent(wsB, 'help.md', helpPage(`B edit ${n}.`));
        await B.publish({ pages: ['help'] });
      },
    },
  });
  await A.init({});
  B = await open(wsB, store, { dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  await writeContent(wsA, 'questions.md', questionsPage('A.'));
  const result = await A.publish({ pages: ['questions'] });
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_REBASE_LIMIT');
  assert.equal(n, 4, 'initial attempt plus 3 rebases');
  assert.equal((await live(store)).cr.entries['/questions'], undefined);
  A.close();
  B.close();
});

test('rename race: a concurrent path-only move of the same page makes the loser conflict', async () => {
  const r = await race({ before: (A) => A.publish({ pages: ['help'] }) });
  const base = await live(r.store);
  assert.ok(base.cr.entries['/help']);
  // Identical bodies; only the path differs, so the entry digest is unchanged.
  await writeContent(r.wsA, 'help.md', (await import('node:fs')).readFileSync(path.join(r.wsA, 'content/help.md'), 'utf8').replace('path: /help', 'path: /help-a'));
  await writeContent(r.wsB, 'help.md', (await import('node:fs')).readFileSync(path.join(r.wsB, 'content/help.md'), 'utf8').replace('path: /help', 'path: /help-b'));
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.publish({ pages: ['help'] });
  });
  const aResult = await r.A.publish({ pages: ['help'] });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'conflict');
  assert.equal(aResult.code, 'PUBLISH_CONFLICT');
  assert.match(aResult.message, /moved from \/help to \/help-b/);
  const now = await live(r.store);
  assert.deepEqual(Object.keys(now.cr.entries), ['/help-b'], "B's URL change is kept");
  assert.equal(now.cr.entries['/help-b'].body, base.cr.entries['/help'].body, 'same body: digest alone cannot see the move');
  r.A.close();
  r.B.close();
});

test('unpublish vs concurrent rename: the unpublish conflicts instead of deleting the moved page', async () => {
  const r = await race({ before: (A) => A.publish({ pages: ['help', 'questions'] }) });
  await writeContent(r.wsB, 'help.md', (await import('node:fs')).readFileSync(path.join(r.wsB, 'content/help.md'), 'utf8').replace('path: /help', 'path: /support'));
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.publish({ pages: ['help'] });
  });
  const aResult = await r.A.unpublish({ pages: ['help'] });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'conflict');
  assert.equal(aResult.code, 'PUBLISH_CONFLICT');
  assert.deepEqual(Object.keys((await live(r.store)).cr.entries).sort(), ['/questions', '/support']);
  r.A.close();
  r.B.close();
});

test('unpublish vs concurrent unrelated publish still rebases and commits', async () => {
  const r = await race({ before: (A) => A.publish({ pages: ['help', 'questions'] }) });
  await writeContent(r.wsB, 'questions.md', questionsPage('B edit.'));
  let bResult;
  r.setInterleave(async () => {
    bResult = await r.B.publish({ pages: ['questions'] });
  });
  const aResult = await r.A.unpublish({ pages: ['help'] });
  assert.equal(bResult.state, 'committed');
  assert.equal(aResult.state, 'committed');
  assert.deepEqual(Object.keys((await live(r.store)).cr.entries), ['/questions']);
  r.A.close();
  r.B.close();
});
