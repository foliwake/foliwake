// The reviewed-preview lookup reads one indexed row: the preview operation that committed a site
// release is found through the preview index, not by parsing every committed operation.
// It returns what the full scan returned, older databases gain the index when opened, and the
// work of one lookup does not grow with the number of committed previews.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { openDatabase } from '../../dist/publish/db.js';
import { reviewedPreviews } from '../../dist/publish/expected-version.js';
import {
  cleanupAll,
  dbIn,
  editFile,
  helpPage,
  live,
  makeWorkspace,
  open,
  questionsPage,
  setup,
  writeContent,
} from './helpers.js';

after(cleanupAll);

const COMMITTED = ['committed', 'invalidation_pending', 'done'];
const INDEX = 'operations_preview_by_site_release';
const INPUT = {
  docs: { snapshot: `ss_${'a'.repeat(32)}`, sequence: 1, revision: 'r1', selected_at: '2026-12-01T10:00:00.000Z' },
};

// The lookup before the index: every committed operation parsed, filtered, the newest kept.
function scannedPreview(db, siteRelease) {
  const found = db
    .intentsInStates(COMMITTED)
    .filter((i) => i.kind === 'preview' && i.target?.site_release === siteRelease);
  return found.at(-1) ?? null;
}

let sequence = 0;
const operationId = () => `op_${String(++sequence).padStart(32, '0')}`;

// A preview-shaped intent; `pages` makes each one tell apart from the others.
function intent(kind, siteRelease, pages, extra = {}) {
  const target = siteRelease
    ? { generation: 1, content_release: 'cr_x', code_release: 'cd_x', site_release: siteRelease }
    : null;
  return {
    operation_id: operationId(),
    kind,
    site: 'local',
    channel: kind === 'preview' ? 'preview' : 'live',
    requested_by: null,
    pages,
    selected: [],
    base: null,
    target,
    rebase_count: 0,
    invalidation: null,
    rollback_to: null,
    init: false,
    inputs: INPUT,
    ...extra,
  };
}

function insert(db, row, state, at) {
  db.insertIntent(row, state, at);
  return row;
}

// Superseded, failed, uncommitted and other-kind operations around the previews that count.
function fillHistory(db) {
  const at = (minute) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z`;
  insert(db, intent('preview', 'sr_a', ['first']), 'committed', at(1));
  insert(db, intent('preview', 'sr_a', ['second']), 'done', at(2));
  insert(db, intent('preview', 'sr_a', ['failed']), 'failed', at(3));
  insert(db, intent('preview', 'sr_a', ['in flight']), 'commit_pending', at(4));
  insert(db, intent('content_publish', 'sr_b', ['published']), 'done', at(5));
  insert(db, intent('preview', 'sr_c', ['refreshing']), 'invalidation_pending', at(6));
  insert(db, intent('preview', 'sr_d', ['tie one']), 'committed', at(7));
  insert(db, intent('preview', 'sr_d', ['tie two']), 'committed', at(7));
  insert(db, intent('preview', null, ['no target']), 'requested', at(8));
  insert(db, intent('preview', 'sr_e', ['conflict']), 'conflict', at(9));
}

function assertSameAsScan(db, siteReleases) {
  for (const siteRelease of siteReleases) {
    const expected = scannedPreview(db, siteRelease);
    assert.deepEqual(db.committedPreview(siteRelease), expected, siteRelease);
    assert.deepEqual(reviewedPreviews({ db }).previewIntentOf(siteRelease), expected, siteRelease);
    assert.equal(db.hasCommittedPreview(siteRelease), expected !== null, siteRelease);
  }
}

test('indexed lookup = scan: newest committed preview; never failed, uncommitted or other kinds', () => {
  const db = openDatabase(':memory:');
  fillHistory(db);
  assertSameAsScan(db, ['sr_a', 'sr_b', 'sr_c', 'sr_d', 'sr_e', 'sr_unknown']);
  assert.deepEqual(db.committedPreview('sr_a').pages, ['second'], 'the newest committed one');
  assert.deepEqual(db.committedPreview('sr_d').pages, ['tie two'], 'same time: the later row');
  assert.equal(db.committedPreview('sr_b'), null, 'a publication is not a preview');
  db.close();
});

test('indexed lookup = scan on a real history: full and selected previews, publications, a refusal', async () => {
  const { ws, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions'] });
  await writeContent(ws, 'questions.md', questionsPage('Draft one.'));
  const full = await publisher.preview({ inputs: INPUT });
  await writeContent(ws, 'help.md', helpPage('Draft help.'));
  const selected = await publisher.preview({ pages: ['help'] });
  const refused = await publisher.preview({ pages: ['no-such-page'] });
  await publisher.publish({ pages: ['questions'], expect: { preview: selected.siteRelease } });
  assert.equal(full.state, 'done');
  assert.equal(selected.state, 'done');
  assert.notEqual(refused.state, 'done');
  publisher.close();

  const db = openDatabase(dbIn(ws));
  const targets = db
    .allOperations()
    .map((row) => JSON.parse(row.intent).target?.site_release)
    .filter(Boolean);
  assert.ok(targets.length >= 4, `targets: ${targets}`);
  assertSameAsScan(db, [...new Set(targets), 'sr_unknown']);
  assert.deepEqual(db.committedPreview(selected.siteRelease).pages, ['help']);
  db.close();
});

// The operations table as it was before the index (same columns), with stored rows.
function oldSchemaDatabase(dbPath) {
  const raw = new DatabaseSync(dbPath);
  raw.exec(`CREATE TABLE operations (operation_id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL,
    intent TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, message TEXT)`);
  const add = raw.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, NULL)');
  const rows = [
    ['preview', 'done', intent('preview', 'sr_old', ['old one']), '2026-11-01T00:00:00.000Z'],
    ['preview', 'done', intent('preview', 'sr_old', ['old two']), '2026-11-02T00:00:00.000Z'],
    ['preview', 'failed', intent('preview', 'sr_old', ['old failed']), '2026-11-03T00:00:00.000Z'],
    ['content_publish', 'done', intent('content_publish', 'sr_live', ['live']), '2026-11-04T00:00:00.000Z'],
  ];
  for (const [kind, state, body, at] of rows) add.run(body.operation_id, kind, state, JSON.stringify(body), at, at);
  raw.close();
}

const indexNames = (db) =>
  db.raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'operations'")
    .all()
    .map((r) => r.name);

// Counts JSON.parse calls and statement reads while `fn` runs.
function instrumented(fn) {
  const parse = JSON.parse;
  const { get, all } = StatementSync.prototype;
  const seen = { parses: 0, statements: [] };
  JSON.parse = (...args) => {
    seen.parses++;
    return parse(...args);
  };
  StatementSync.prototype.get = function (...args) {
    seen.statements.push(this.sourceSQL);
    return get.apply(this, args);
  };
  StatementSync.prototype.all = function (...args) {
    seen.statements.push(this.sourceSQL);
    return all.apply(this, args);
  };
  try {
    return { result: fn(), ...seen };
  } finally {
    JSON.parse = parse;
    Object.assign(StatementSync.prototype, { get, all });
  }
}

// The plan of a query the lookup really ran: a search by the index key. `SCAN ... USING INDEX` would
// still evaluate the key of every preview, so the whole step is compared, not just the index name.
function assertIndexedSearch(db, sql, siteRelease) {
  const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(siteRelease, ...COMMITTED);
  const tableReads = plan.map((step) => step.detail).filter((detail) => detail.includes('operations'));
  assert.deepEqual(tableReads, [`SEARCH operations USING INDEX ${INDEX} (<expr>=?)`], sql);
}

// Both lookups, run through the production code: what they returned, parsed and asked SQLite.
function runLookups(db, siteRelease) {
  const lookup = reviewedPreviews({ db });
  const found = instrumented(() => lookup.previewIntentOf(siteRelease));
  const recorded = instrumented(() => lookup.previewRecorded(siteRelease));
  for (const { statements } of [found, recorded]) {
    assert.equal(statements.length, 1, 'one query');
    assertIndexedSearch(db, statements[0], siteRelease);
  }
  return { found, recorded };
}

test('forward-only migration: an older database gains the preview index; reopening is a no-op', async () => {
  const ws = await makeWorkspace();
  const dbPath = dbIn(ws, 'old.sqlite');
  await mkdir(path.dirname(dbPath), { recursive: true });
  oldSchemaDatabase(dbPath);

  const db = openDatabase(dbPath);
  assert.ok(indexNames(db).includes(INDEX));
  assertSameAsScan(db, ['sr_old', 'sr_live', 'sr_unknown']);
  assert.deepEqual(db.committedPreview('sr_old').pages, ['old two']);
  runLookups(db, 'sr_old'); // SQLite picks the new index by itself for the production queries
  db.close();

  const again = openDatabase(dbPath);
  assert.deepEqual(
    indexNames(again).filter((name) => name === INDEX),
    [INDEX],
  );
  assert.deepEqual(again.committedPreview('sr_old').pages, ['old two']);
  again.close();
});

const PAGES = Array.from({ length: 200 }, (_, i) => `page-${i}`);

test('scaling guard: with many committed previews one lookup runs one indexed query and parses one intent', () => {
  const db = openDatabase(':memory:');
  const previews = 60;
  for (let i = 0; i < previews; i++) {
    insert(
      db,
      intent('preview', `sr_${i}`, PAGES, { snapshot: PAGES }),
      'done',
      `2026-12-01T10:00:${String(i).padStart(2, '0')}.000Z`,
    );
  }

  const { found, recorded } = runLookups(db, 'sr_30');
  assert.equal(found.result.target.site_release, 'sr_30');
  assert.equal(found.parses, 1, 'one intent body parsed');
  assert.equal(recorded.result, true);
  assert.equal(recorded.parses, 0, 'an existence check parses no body');
  assert.match(recorded.statements[0], /^SELECT 1 AS found FROM operations\s/, 'it selects a constant, not a body');
  db.close();
});

test('a publication of a reviewed preview looks its preview operation up once, not again to compare', async () => {
  const { ws, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions'] });
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const reviewed = await publisher.preview({ pages: ['questions'], inputs: INPUT });
  assert.equal(reviewed.state, 'done');

  const isLookup = (sql) => sql.includes("json_extract(intent, '$.target.site_release')");
  const { get, all } = StatementSync.prototype;
  const lookups = [];
  const record = (original) =>
    function (...args) {
      if (isLookup(this.sourceSQL)) lookups.push(this.sourceSQL);
      return original.apply(this, args);
    };
  StatementSync.prototype.get = record(get);
  StatementSync.prototype.all = record(all);
  let result;
  try {
    result = await publisher.publish({
      pages: ['questions'],
      expect: { preview: reviewed.siteRelease },
      inputs: INPUT,
    });
  } finally {
    Object.assign(StatementSync.prototype, { get, all });
  }
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.equal(lookups.length, 1, 'one reviewed-preview lookup per publication');
  publisher.close();
});

// A preview of `questions` whose publisher stopped right after the CAS: the preview ref names it, its
// operation is still `commit_pending`. `home` is in that preview only as live had it, and changes after it.
async function previewStoppedAfterCas() {
  const { ws, store, publisher } = await setup();
  await publisher.publish({ pages: ['home', 'questions'] });
  publisher.close();
  await writeContent(ws, 'questions.md', questionsPage('Reviewed answer.'));
  const stopped = {};
  const afterCas = (intent) => {
    stopped.operationId = intent.operation_id;
    stopped.siteRelease = intent.target.site_release;
    throw new Error('stopped after the CAS');
  };
  const crashing = await open(ws, store, { hooks: { afterCas } });
  await assert.rejects(crashing.preview({ pages: ['questions'] }), /stopped after the CAS/);
  crashing.close();
  await editFile(ws, 'content/index.md', (text) => `${text}\nChanged after the preview.\n`);
  return { ws, store, ...stopped };
}

function commitStopped(ws, operationId) {
  const db = openDatabase(dbIn(ws));
  const stopped = db.loadIntent(operationId);
  assert.equal(stopped.state, 'commit_pending');
  db.saveIntent(stopped, '2026-12-01T12:00:00.000Z', 'committed');
  db.close();
}

async function publishHome({ ws, store, siteRelease }, hooks = {}) {
  const publisher = await open(ws, store, { hooks });
  const result = await publisher.publish({ pages: ['home'], expect: { preview: siteRelease } });
  publisher.close();
  return result;
}

test('a preview committed before the check: a page it did not prepare is refused as not previewed', async () => {
  const stopped = await previewStoppedAfterCas();
  commitStopped(stopped.ws, stopped.operationId);
  const result = await publishHome(stopped);
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_NOT_PREVIEWED');
});

test('a preview committed between the check and the comparison is refused as changed (one read)', async () => {
  const stopped = await previewStoppedAfterCas();
  const before = await live(stopped.store);
  let committed = 0;
  // afterSnapshot runs after expect.check and before the comparison.
  const afterSnapshot = () => {
    commitStopped(stopped.ws, stopped.operationId);
    committed++;
  };
  const result = await publishHome(stopped, { afterSnapshot });
  assert.equal(committed, 1);
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'PUBLISH_PREVIEW_CHANGED');
  assert.deepEqual(await live(stopped.store), before, 'live is unchanged');
});
