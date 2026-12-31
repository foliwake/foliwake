// Operations whose lists were removed (src/publish/intent-facts.ts): whoever reads the state database gets the same
// from a whole and a reduced copy, but for what is named here; and whoever recovers, sends again or saves refuses.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { liveDelivery, pendingRefreshes } from '../../dist/admin/release-delivery.js';
import { stateDatabaseLookup } from '../../dist/history/state-lookup.js';
import { recordedPreview } from '../../dist/operations/recorded-preview.js';
import { recordedRelease } from '../../dist/operations/recorded-release.js';
import { openDatabase } from '../../dist/publish/db.js';
import { INTENT_FIELDS } from '../../dist/publish/intent-facts.js';
import { readSiteState } from '../../dist/server/backup/site-facts.js';
import { inspectDatabase } from '../../dist/sites/binding-database.js';
import { operationUses } from '../../dist/sources/snapshot-uses.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import {
  cleanupAll,
  dbIn,
  editFile,
  fakeClock,
  helpPage,
  open,
  questionsPage,
  readJson,
  setup,
  writeContent,
} from '../publish/helpers.js';
import { cleanDatabase, removalTimes } from './real-cleaning.js';
import { REMOVED_AT, copyDatabase, reduceRows } from './reduced-rows.js';

const T = { timeout: 120_000 };
const LISTS = Object.keys(INTENT_FIELDS).filter((name) => INTENT_FIELDS[name] === 'list');
const INPUTS = {
  docs: { snapshot: `ss_${'a'.repeat(32)}`, sequence: 1, revision: 'r1', selected_at: '2026-10-01T10:00:00.000Z' },
};
const purger = () => ({ kind: 'recording', target: 'recording', purge: async () => {} });

/** A site with a publication, a full preview and two of selected pages over it; the database is closed. */
async function madeHistory() {
  const clock = fakeClock();
  const { ws, store, publisher } = await setup({ now: clock.now, purger: purger() });
  const step = async (work) => {
    clock.advance(60_000);
    const result = await work;
    assert.ok(['done', 'committed'].includes(result.state), JSON.stringify(result));
    return result;
  };
  const editHome = (text) => editFile(ws, 'content/index.md', (page) => page.replace(/^title:.*$/m, `title: ${text}`));
  const published = await step(publisher.publish({ pages: ['home', 'questions'] }));
  await writeContent(ws, 'questions.md', questionsPage('Draft one.'));
  await writeContent(ws, 'help.md', helpPage('Draft help.'));
  const full = await step(publisher.preview({ inputs: INPUTS }));
  await editHome('Home two');
  const home = await step(publisher.preview({ pages: ['home'], inputs: INPUTS }));
  await writeContent(ws, 'questions.md', questionsPage('Draft two.'));
  const questions = await step(publisher.preview({ pages: ['questions'], inputs: INPUTS }));
  const older = await store.get('refs/preview.json');
  await writeContent(ws, 'help.md', helpPage('Help again.'));
  const help = await step(publisher.preview({ pages: ['help'], inputs: INPUTS }));
  const failed = await publisher.preview({ pages: ['no-such-page'] });
  assert.equal(failed.state, 'failed');
  clock.advance(60_000);
  await publisher.runInvalidations();
  publisher.close();
  return { ws, store, clock, published, full, home, questions, help, older: older.body };
}

async function storeCopy(store) {
  const copy = createMemoryStore();
  for (const key of store.keys()) {
    const { body, contentType } = await store.get(key);
    const written = await copy.putCreateOnly(key, body, contentType);
    assert.equal(written.status, 'created', key);
  }
  return copy;
}

let history;
let whole;
let reduced;
let cleaned; // by the engine itself, which leaves the newest releases whole
before(async () => {
  history = await madeHistory();
  [whole, reduced, cleaned] = ['whole', 'reduced', 'cleaned'].map((name) => dbIn(history.ws, `${name}.sqlite`));
  for (const file of [whole, reduced, cleaned]) copyDatabase(dbIn(history.ws), file);
  assert.ok(reduceRows(reduced).operations >= 6);
  assert.ok((await cleanDatabase(cleaned)).operations >= 3);
}, T);
after(cleanupAll);

/** What `read` answers from a database, opened as a reader opens it. */
function reading(file, read) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

describe('the readers of a finished operation', () => {
  const same = async (read) => {
    const expected = await read(whole);
    assert.deepEqual(await read(reduced), expected);
    assert.deepEqual(await read(cleaned), expected);
    return expected;
  };

  test('the facts of every operation: all fields but the lists, which are gone, and the time they went', T, () => {
    const [a, b] = [openDatabase(whole), openDatabase(reduced)];
    try {
      let lists = 0;
      for (const { operation_id: id, details_removed_at: mark } of b.allOperations()) {
        const intent = a.loadIntent(id);
        const { details_removed_at: removedAt, ...facts } = b.loadIntentFacts(id);
        lists += LISTS.filter((name) => name in intent).length;
        const expected = Object.fromEntries(Object.entries(intent).filter(([name]) => !LISTS.includes(name)));
        assert.deepEqual(facts, expected, id);
        assert.deepEqual([mark, removedAt], [REMOVED_AT, REMOVED_AT]);
        assert.deepEqual(a.loadIntentFacts(id), intent, 'a whole one says nothing of a removal');
        assert.equal(b.operationState(id), intent.state);
        assert.deepEqual(b.history(id), a.history(id));
      }
      assert.ok(lists >= 6, `${lists} lists`);
      assert.equal(b.operationState('op_none'), null);
    } finally {
      a.close();
      b.close();
    }
  });

  test('the recorded previews and releases: pages, sources, what was left out', T, async () => {
    for (const { siteRelease } of [history.full, history.home, history.questions, history.help]) {
      const recorded = await same((file) => recordedPreview(file, siteRelease));
      assert.deepEqual(recorded.inputs, INPUTS);
      assert.ok(recorded.fromSources.length > 0, 'the pages of the sources, which decide what a refresh offers');
    }
    const record = await readJson(history.store, `site-releases/${history.published.siteRelease}.json`);
    assert.ok((await same((file) => recordedRelease(file, record))).codeRevisions.length > 0);
  });

  test('page history, delivery, backup, adoption, and the use of source snapshots', T, async () => {
    const ids = reading(whole, (db) => db.prepare('SELECT operation_id AS id FROM operations').all()).map(
      ({ id }) => id,
    );
    assert.ok((await same((file) => stateDatabaseLookup(file)(ids))).size > 0);
    const { operationId, siteRelease } = history.published;
    const site = { id: 'local' };
    assert.notEqual((await same((file) => liveDelivery(file, operationId, site, siteRelease))).state, 'unknown');
    await same((file) => pendingRefreshes(file));
    const known = await same((file) => reading(file, readSiteState));
    assert.deepEqual([known.live.release, known.preview.release], [siteRelease, history.help.siteRelease]);
    assert.ok((await same((file) => reading(file, operationUses))).preview.size > 0);
    const facts = ({ intent, ...row }) => {
      const { target, channel, reconciled_through: through, code_release: code } = intent;
      return { ...row, target, channel, through, code };
    };
    await same(async (file) => {
      const report = await inspectDatabase(file);
      return {
        ...report,
        ...Object.fromEntries(['operations', 'committed'].map((key) => [key, report[key].map(facts)])),
      };
    });
  });
});

describe('the publisher on a whole, a reduced and a cleaned copy', () => {
  /** Random IDs by the order they come in, so that two runs can be compared. */
  function withoutRandomIds(value) {
    const names = new Map();
    const text = JSON.stringify(value).replace(/\b(op|sr|sel)_[0-9a-f]{32}\b/g, (id, kind) => {
      if (!names.has(id)) names.set(id, `${kind}#${names.size}`);
      return names.get(id);
    });
    return JSON.parse(text);
  }

  /** The same work on the copies, each with a store and a clock of its own; what it answered, and the rows it left. */
  async function onEach(work, { previewRef = null } = {}) {
    const run = async (file, name) => {
      const target = dbIn(history.ws, `${name}-${Math.random().toString(16).slice(2)}.sqlite`);
      copyDatabase(file, target);
      const store = await storeCopy(history.store);
      if (previewRef)
        await store.putIfMatch('refs/preview.json', previewRef, (await store.get('refs/preview.json')).token);
      const clock = fakeClock(history.clock.now().getTime());
      const publisher = await open(history.ws, store, { dbPath: target, now: clock.now, purger: purger() });
      const db = openDatabase(target);
      try {
        return withoutRandomIds(await work({ publisher, store, db, clock }));
      } finally {
        db.close();
        publisher.close();
      }
    };
    return [await run(whole, 'run-whole'), await run(reduced, 'run-reduced'), await run(cleaned, 'run-cleaned')];
  }
  const sameOnEach = async (work, options) => {
    const [expected, ...answers] = await onEach(work, options);
    for (const answer of answers) assert.deepEqual(answer, expected);
    return expected;
  };
  const succeeded = (result) => {
    assert.ok(['done', 'committed'].includes(result.state), JSON.stringify(result));
    return result;
  };

  test('status: the rows are the same, and say when their lists were removed', T, async () => {
    const [expected, ...answers] = await onEach(async ({ publisher }) => publisher.status());
    const times = [answers[0].operations.map(() => REMOVED_AT), [...removalTimes(cleaned).values()].sort()];
    for (const [i, answer] of answers.entries()) {
      const removedAt = answer.operations.flatMap((row) => row.details_removed_at ?? []);
      assert.deepEqual(removedAt.sort(), times[i]);
      const rows = answer.operations.map(({ details_removed_at: _at, ...row }) => row);
      assert.deepEqual({ ...answer, operations: rows }, expected);
    }
    assert.ok(expected.operations.every((row) => !('details_removed_at' in row)));
  });

  test('recovery has nothing to do, and the preview that waits for a publication is told', T, async () => {
    const { recovered, version } = await sameOnEach(async ({ publisher }) => ({
      recovered: await publisher.recover(),
      version: await publisher.previewVersion(),
    }));
    assert.deepEqual(recovered.operations, []);
    assert.deepEqual(version.pages, ['help']);
  });

  test('a reviewed preview is published, then rolled back; another one is refused', T, async () => {
    const { published, refused } = await sameOnEach(async ({ publisher, clock }) => {
      const request = { pages: ['help'], inputs: INPUTS };
      const refused = await publisher.publish({ ...request, expect: { preview: history.home.siteRelease } });
      const published = succeeded(
        await publisher.publish({ ...request, expect: { preview: history.help.siteRelease } }),
      );
      clock.advance(60_000);
      const back = succeeded(await publisher.rollback({ to: history.published.siteRelease }));
      return { refused, published, back, status: (await publisher.status()).live };
    });
    assert.equal(refused.code, 'PUBLISH_PREVIEW_CHANGED');
    assert.ok(published.siteRelease);
  });

  test(
    'previews over a reduced one: who prepared a kept page is known, also when the bucket went back',
    T,
    async () => {
      const kept = async ({ publisher, db }) => {
        const made = succeeded(await publisher.preview({ pages: ['help'], inputs: INPUTS }));
        return { made, retained: db.loadIntentFacts(made.operationId).retained };
      };
      for (const options of [{}, { previewRef: history.older }]) {
        const { retained } = await sameOnEach(kept, options);
        assert.deepEqual(retained.map(({ page_id: page }) => page).sort(), ['home', 'questions']);
        assert.ok(retained.every(({ prepared_by: by }) => by !== null));
      }
    },
  );

  test('a page taken off the preview, and a preview of every page', T, async () => {
    await sameOnEach(async ({ publisher }) => {
      const expectPreview = history.help.siteRelease;
      const without = succeeded(await publisher.unpreview({ path: '/help', expectPreview, requestedBy: 'test' }));
      return { without, full: succeeded(await publisher.preview({ inputs: INPUTS })) };
    });
  });
});

describe('a reduced intent is refused where a whole one is needed', () => {
  const REFUSED = { code: 'OPERATION_DETAILS_REMOVED', message: /were removed on 2026-12-01T03:00:00\.000Z/ };

  /** A copy with a whole intent in memory whose row was reduced meanwhile. */
  function reducedMeanwhile(work) {
    const file = path.join(path.dirname(whole), `save-${Math.random().toString(16).slice(2)}.sqlite`);
    copyDatabase(whole, file);
    const db = openDatabase(file);
    try {
      const intent = db.loadIntent(history.full.operationId);
      reduceRows(file);
      const row = () => db.raw.prepare('SELECT * FROM operations WHERE operation_id = ?').get(intent.operation_id);
      return work({ db, intent, row });
    } finally {
      db.close();
    }
  }

  test('to load it, or among those of a state', T, () => {
    const db = openDatabase(reduced);
    try {
      assert.throws(() => db.loadIntent(history.full.operationId), REFUSED);
      assert.throws(() => db.intentsInStates(['done']), REFUSED);
      assert.equal(db.loadIntent('op_none'), null);
    } finally {
      db.close();
    }
  });

  test('to save it: nothing is written, the history has no new entry, the object in memory is as it was', T, () => {
    reducedMeanwhile(({ db, intent, row }) => {
      const before = { row: row(), history: db.history(intent.operation_id), intent: structuredClone(intent) };
      assert.throws(() => db.saveIntent(intent, REMOVED_AT, 'invalidation_pending', 'again'), REFUSED);
      assert.throws(() => db.saveIntent(intent, REMOVED_AT), REFUSED);
      assert.throws(() => db.saveIntentBody(intent), REFUSED);
      assert.deepEqual({ row: row(), history: db.history(intent.operation_id), intent }, before);
    });
  });

  test('a finished one, also when it is whole, keeps the release that it made: that is evidence', T, () => {
    const file = dbIn(history.ws, 'finished.sqlite');
    copyDatabase(whole, file);
    const db = openDatabase(file);
    try {
      const intent = db.loadIntent(history.full.operationId);
      const changed = { ...intent, target: { ...intent.target, generation: 99 } };
      const refused = /has committed; which release it made cannot be changed/;
      assert.throws(() => db.saveIntentBody(changed), refused);
      assert.throws(() => db.saveIntent(changed, REMOVED_AT), refused);
      assert.throws(() => db.saveIntent(changed, REMOVED_AT, 'done'), refused);
      assert.deepEqual(db.loadIntent(history.full.operationId), intent);
    } finally {
      db.close();
    }
  });

  test('to save it with other work: that work is undone too', T, () => {
    reducedMeanwhile(({ db, intent, row }) => {
      const before = row();
      const together = () =>
        db.transaction(() => {
          db.setMeta('with-it', 'written');
          db.saveIntent(intent, REMOVED_AT, 'done');
        });
      assert.throws(together, REFUSED);
      assert.equal(db.getMeta('with-it'), null);
      assert.deepEqual(row(), before);
    });
  });

  test('a late refresh of a finished operation is acknowledged: its intent is not needed', T, async () => {
    const file = dbIn(history.ws, 'late.sqlite');
    copyDatabase(reduced, file);
    const db = openDatabase(file);
    const { operationId } = history.published;
    const refresh = { operationId, phase: 'final', urls: ['/'], allHtml: false, dueAt: 0, target: 'recording' };
    db.raw.exec('DELETE FROM invalidations');
    db.enqueueInvalidation(refresh);
    const publisher = await open(history.ws, history.store, { dbPath: file, purger: purger() });
    try {
      const { processed, pending } = await publisher.runInvalidations();
      assert.deepEqual({ processed, pending }, { processed: 1, pending: 0 });
      assert.equal(db.operationState(operationId), 'done');
    } finally {
      publisher.close();
      db.close();
    }
  });
});
