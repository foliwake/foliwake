// What a cleaning knows of the rows (src/operations/detail-removal/known-rows.ts) is always what a full read says,
// after any change that another connection commits. And on a long history the database is held only for a short time.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { KnownRows } from '../../dist/operations/detail-removal/known-rows.js';
import { readFacts } from '../../dist/operations/detail-removal/scan.js';
import { apply, filledSite, seenOf, withDatabase } from './detail-apply-site.js';
import { addBranchOperation, addCore, addIntent, addLink, addRefresh, intentOf } from './detail-removal-site.js';

const T = { timeout: 120_000 };
const DOCS = { id: 'docs', mayHaveOtherNames: false };
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-known-rows-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const byId = (a, b) => (a.id < b.id ? -1 : 1);
const asText = (blockers) => blockers.map((blocker) => JSON.stringify(blocker)).sort();

/** The facts in an order of their own. */
const sorted = ({ facts, waiting, blockers }) => ({
  facts: [...facts].sort(byId),
  waiting: [...waiting].sort(),
  blockers: asText(blockers),
});

function inTransaction(db, end, read) {
  db.exec('BEGIN');
  const found = read();
  db.exec(end);
  return found;
}

const rewrite = (db, id, change) => {
  const { intent } = db.prepare('SELECT intent FROM operations WHERE operation_id = ?').get(id);
  const changed = JSON.stringify(change(JSON.parse(intent)));
  assert.equal(changed.length, intent.length, 'a body of the same length');
  db.prepare('UPDATE operations SET intent = ? WHERE operation_id = ?').run(changed, id);
};

const CHANGES = {
  nothing: () => {},
  'new rows': (db) => {
    addIntent(db, { id: 'op_new', days: 1, intent: intentOf({ generation: 7 }) });
    addCore(db, { id: 'co_new', state: 'running', finishedAt: null });
    addBranchOperation(db, { id: 'op_branch', state: 'requested' });
  },
  'another state': (db) => db.exec("UPDATE operations SET state = 'commit_unknown' WHERE operation_id = 'op_p2'"),
  'another time': (db) => db.exec("UPDATE core_operations SET finished_at = '2026-06-29' WHERE id = 'co_old'"),
  'lists that are gone': (db) => db.exec("UPDATE operations SET details_removed_at = 'x' WHERE operation_id = 'op_p1'"),
  'a pending refresh': (db) => addRefresh(db, 'op_l1'),
  'a pending delivery': (db) => {
    const pending = JSON.stringify({ state: 'pending' });
    db.prepare("UPDATE core_operations SET delivery = ? WHERE id = 'co_publish'").run(pending);
    addLink(db, 'co_publish', 'op_p3');
  },
  'a link whose operation is gone': (db) => addLink(db, 'co_gone', 'op_p3'),
  'the newest release rewritten in the same length': (db) =>
    rewrite(db, 'op_p4', (intent) => ({ ...intent, target: { ...intent.target, generation: 0 } })),
  'a record of another site': (db) => db.exec("UPDATE core_operations SET site = 'other' WHERE id = 'co_old'"),
  'a record that cannot be read': (db) =>
    db.exec("UPDATE operations SET updated_at = '?' WHERE operation_id = 'op_p3'"),
  'a row that is gone': (db) => db.exec("DELETE FROM operations WHERE operation_id = 'op_p3'"),
  'a row that took the place of another': (db) =>
    db.exec("UPDATE core_operations SET id = 'co_other' WHERE id = 'co_older'"),
  'all rows moved': (db) => db.exec('VACUUM'),
};

for (const end of ['COMMIT', 'ROLLBACK']) {
  test(`after each change the known facts are those of a full read; its transactions end with ${end}`, T, async () => {
    for (const [name, change] of Object.entries(CHANGES)) {
      const { site } = await filledSite(tmp);
      const db = new DatabaseSync(site.dbPath);
      try {
        const known = new KnownRows(db);
        for (const step of [() => {}, change, CHANGES['new rows'] === change ? () => {} : CHANGES['new rows']]) {
          withDatabase(site, step);
          const found = inTransaction(db, end, () => known.factsNow(DOCS));
          assert.deepEqual(sorted(found), sorted(inTransaction(db, 'COMMIT', () => readFacts(db, DOCS))), name);
          for (const fact of found.facts.filter(({ table }) => table !== 'branch_operations')) {
            assert.equal(known.row(fact.table, fact.id).fact, fact, name);
          }
        }
      } finally {
        db.close();
      }
    }
  });
}

const LONG = 50_000;

/** Finished publications, each with an operation of core, the link between them, and a refresh that is done. */
function longHistory(db) {
  db.exec('BEGIN');
  for (let i = 0; i < LONG; i++) {
    addIntent(db, { id: `op_${i}`, kind: 'content_publish', intent: intentOf({ channel: 'live', generation: i + 1 }) });
    addRefresh(db, `op_${i}`, 'acked');
    addCore(db, { id: `co_${i}`, kind: 'publish', result: { state: 'done' } });
    addLink(db, `co_${i}`, `op_${i}`);
  }
  db.exec('COMMIT');
}

/**
 * How long each write transaction of a batch took (ms), while `work` is done. `before`: called before each write
 * transaction, that of the lease included; only the last one before a commit of the cleaning is timed.
 */
async function batchTimes(work, before) {
  const { exec } = DatabaseSync.prototype;
  const times = [];
  let started = 0;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'BEGIN IMMEDIATE') {
      before((text) => exec.call(this, text));
      started = performance.now();
    }
    return exec.call(this, sql);
  };
  try {
    await work((_name, when) => {
      if (when === 'after') times.push(performance.now() - started);
    });
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  return times.slice(1); // without the approval
}

test('100,000 finished operations with 50,000 links: a batch holds the database for a moment', T, async (t) => {
  const { site } = await filledSite(tmp, longHistory);
  const seen = await seenOf(site);
  assert.equal(seen.candidates.length, LONG - 1);
  const other = new DatabaseSync(site.dbPath);
  try {
    const write = other.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('test', ?)");
    let writes = 0;
    const cases = {
      'nobody else writes': () => {},
      'somebody writes right before each batch': () => write.run(String(++writes)),
    };
    for (const [name, before] of Object.entries(cases)) {
      const stop = new AbortController();
      let batches = 0;
      const times = await batchTimes(
        (note) =>
          apply(site, {
            seen,
            limits: undefined,
            signal: stop.signal,
            onCommit: (...commit) => {
              note(...commit);
              if (commit[1] === 'after' && ++batches > 20) stop.abort();
            },
          }),
        before,
      );
      const longest = Math.max(...times);
      const middle = times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)];
      t.diagnostic(`${name}: ${times.length} batches, ${middle.toFixed(0)} ms each, ${longest.toFixed(0)} ms at most`);
      assert.ok(times.length >= 20);
      assert.ok(middle < 1_000, `${middle} ms`); // far above what was measured: test computers are slow
    }
    assert.ok(writes > 20);
  } finally {
    other.close();
  }
});
