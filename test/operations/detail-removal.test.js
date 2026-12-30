// `foliwake operation gc` on state databases (src/operations/detail-removal/): what it reports, what blocks a site,
// old and damaged schemas, and that it changes nothing.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { detailReportLines } from '../../dist/cli/render/operation-gc.js';
import { trustConfig } from '../../dist/shared/config-trust.js';
import { reportSite } from '../../dist/operations/detail-removal/site-report.js';
import { closeSiteStores, serverDatabaseFile } from '../../dist/sites/store/open.js';
import { hostedServer } from '../sites/sites-database-helpers.js';
import {
  NOW,
  addBranchOperation,
  addCore,
  addIntent,
  addLink,
  addRefresh,
  bind,
  intentOf,
  makeState,
  project,
} from './detail-removal-site.js';

const T = { timeout: 120_000 };
const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-detail-removal-'));
const hosted = [];
after(() => {
  closeSiteStores();
  for (const dir of [tmp, ...hosted]) rmSync(dir, { recursive: true, force: true });
});

/** A site whose database `fill` filled; its report, as of NOW. */
async function reported(fill) {
  const { site } = await filled(fill);
  return reportSite(site, () => NOW);
}

async function filled(fill) {
  const dir = mkdtempSync(path.join(tmp, 'site-'));
  const { file, sites } = await project(dir);
  const site = sites.get('docs');
  const db = await makeState(site);
  try {
    fill(db, site);
  } finally {
    db.close();
  }
  return { dir, file, site };
}

function gc(file, args = [], env = {}) {
  const options = { encoding: 'utf8', timeout: 60_000, env: { ...process.env, NODE_NO_WARNINGS: '1', ...env } };
  return spawnSync(process.execPath, [CLI, 'operation', 'gc', '--config', file, ...args], options);
}

const operations = (amounts) => Object.fromEntries(Object.entries(amounts).map(([name, a]) => [name, a.operations]));
const blockers = ({ blocked }) => (blocked?.first ?? []).map(({ reason, operation }) => [reason, operation]);

/** Two old previews and publications, two old syncs, and a young one of each. */
function ordinaryHistory(db) {
  addIntent(db, { id: 'op_p1', intent: intentOf({ generation: 1 }) });
  addIntent(db, { id: 'op_p2', intent: intentOf({ generation: 2 }) });
  addIntent(db, { id: 'op_l1', kind: 'content_publish', intent: intentOf({ channel: 'live', generation: 1 }) });
  addIntent(db, { id: 'op_l2', kind: 'content_publish', intent: intentOf({ channel: 'live', generation: 2 }) });
  addIntent(db, { id: 'op_f', state: 'failed', days: 20, intent: intentOf({ generation: 99 }) });
  addCore(db, { id: 'co_old' });
  addCore(db, { id: 'co_older', days: 200 });
  addCore(db, { id: 'co_young', days: 10 });
  addCore(db, { id: 'co_publish', kind: 'publish', result: { state: 'done' } });
  addBranchOperation(db, { id: 'op_b' });
}

describe('the report of a site', () => {
  test('what goes with 90 days, what stays and why, and the sizes at each age', T, async () => {
    const report = await reported(ordinaryHistory);
    assert.equal(report.blocked, null);
    assert.deepEqual(operations(report.removable), { previews: 1, publications: 1, syncs: 2 });
    assert.deepEqual(operations(report.kept), { unclear: 0, young: 2, refresh: 0, newest: 2 });
    assert.deepEqual(
      report.byAge.map(({ days, operations: count }) => [days, count]),
      [
        [7, 6],
        [14, 5],
        [30, 4],
        [90, 4],
      ],
    );
    assert.equal(report.withoutLists, 2);
    const removed = Object.values(report.removable).reduce((sum, { bytes }) => sum + bytes, 0);
    assert.equal(report.byAge[3].bytes, removed);
    assert.ok(report.byAge[0].bytes > report.byAge[1].bytes && report.byAge[1].bytes > removed && removed > 0);
    assert.equal(report.scannedAt, NOW.toISOString());
  });

  test('what stays is the stored size without what goes', T, async () => {
    const { site } = await filled(ordinaryHistory);
    const { stays, removable } = await reportSite(site, () => NOW);
    const db = new DatabaseSync(site.dbPath, { readOnly: true });
    const sum = (table, column) => db.prepare(`SELECT SUM(octet_length(${column})) AS n FROM ${table}`).get().n;
    const stored = { results: sum('core_operations', 'result'), intents: sum('operations', 'intent') };
    db.close();
    assert.equal(stays.results, stored.results - removable.syncs.bytes);
    assert.equal(stays.intents, stored.intents - removable.previews.bytes - removable.publications.bytes);
  });

  test('pending refreshes hold their publication, also through the link of a pending delivery', T, async () => {
    const report = await reported((db) => {
      ordinaryHistory(db);
      addRefresh(db, 'op_p1');
      addRefresh(db, 'op_l2', 'acked');
      addCore(db, { id: 'co_pending', kind: 'publish', delivery: { state: 'pending' } });
      addLink(db, 'co_pending', 'op_l1');
      addLink(db, 'co_pending', 'content#4', 'attempt');
    });
    assert.equal(report.blocked, null);
    assert.deepEqual(operations(report.removable), { previews: 0, publications: 0, syncs: 2 });
    assert.equal(report.kept.refresh.operations, 2);
  });

  test('the space that is free inside the file', T, async () => {
    const report = await reported((db) => {
      addCore(db, { id: 'co_large', result: { results: [{ items: ['x'.repeat(500_000)] }] } });
      db.exec("DELETE FROM core_operations WHERE id = 'co_large'");
    });
    // Whole pages: the ends of the row shared theirs with others.
    assert.ok(report.database.reusableBytes >= 490_000, String(report.database.reusableBytes));
    assert.ok(report.database.bytes > report.database.reusableBytes);
  });

  test('without a state database there is nothing, and none is made', T, async () => {
    const { sites } = await project(mkdtempSync(path.join(tmp, 'site-')));
    const report = await reportSite(sites.get('docs'), () => NOW);
    assert.equal(report.database, null);
    assert.equal(report.blocked, null);
    assert.equal(existsSync(sites.get('docs').stateDir), false);
  });
});

describe('a blocked site', () => {
  /** The history, with one more row; sizes are still told. */
  async function blockedBy(add) {
    const report = await reported((db, site) => {
      ordinaryHistory(db);
      add(db, site);
    });
    assert.ok(report.byAge[3].bytes > 0);
    return blockers(report);
  }

  test('unfinished work and unknown states and kinds, by the operation', T, async () => {
    const running = (db) => addCore(db, { id: 'co_x', kind: 'publish', state: 'running', finishedAt: null });
    assert.deepEqual(await blockedBy(running), [['unfinished', 'co_x']]);
    assert.deepEqual(await blockedBy((db) => addIntent(db, { id: 'op_x', state: 'commit_unknown' })), [
      ['unfinished', 'op_x'],
    ]);
    assert.deepEqual(await blockedBy((db) => addBranchOperation(db, { id: 'op_x', state: 'commit_pending' })), [
      ['unfinished', 'op_x'],
    ]);
    assert.deepEqual(await blockedBy((db) => addCore(db, { id: 'co_x', kind: 'later-kind' })), [
      ['unknown-kind', 'co_x'],
    ]);
    assert.deepEqual(await blockedBy((db) => addIntent(db, { id: 'op_x', state: 'later' })), [
      ['unknown-state', 'op_x'],
    ]);
    assert.deepEqual(await blockedBy((db) => addRefresh(db, 'op_p1', 'later')), [['unknown-state', 'op_p1']]);
  });

  test('records that cannot be read', T, async () => {
    const rows = [
      (db) => {
        // An index over the record refuses such a row now; a database from before the indexes can have one.
        db.exec('DROP INDEX operations_preview_by_site_release; DROP INDEX operations_by_preview_mode_and_time');
        addIntent(db, { id: 'x', intent: '{"channel":' });
      },
      (db) => addIntent(db, { id: 'x', intent: '[]' }),
      (db) => addIntent(db, { id: 'x', at: 'yesterday' }),
      (db) => addCore(db, { id: 'x', result: 'not json' }),
      (db) => addCore(db, { id: 'x', result: { results: 'none' } }),
      (db) => addCore(db, { id: 'x', kind: 'publish', result: 'not json' }),
      (db) => addCore(db, { id: 'x', delivery: { state: 'later' } }),
      (db) => addCore(db, { id: 'x', finishedAt: null }),
      (db) => addBranchOperation(db, { id: 'x', intent: 'not json' }),
    ];
    for (const add of rows) assert.deepEqual(await blockedBy(add), [['unreadable', 'x']], String(add));
  });

  test('a commit that does not say its release', T, async () => {
    const add = (db) => addIntent(db, { id: 'op_x', intent: intentOf({ generation: null }) });
    assert.deepEqual(await blockedBy(add), [['missing-evidence', 'op_x']]);
  });

  test(
    'a state folder of another site or storage, without a record of its site, or with a damaged one',
    T,
    async () => {
      assert.deepEqual(await blockedBy((_db, site) => bind(site, { site: 'other' })), [['other-site', null]]);
      assert.deepEqual(await blockedBy((_db, site) => bind(site, { storage_target: 'http://x/y' })), [
        ['other-site', null],
      ]);
      assert.deepEqual(await blockedBy((db) => addCore(db, { id: 'co_x', site: 'other' })), [['other-site', 'co_x']]);
      const record = (site) => path.join(site.stateDir, 'site-binding.json');
      assert.deepEqual(await blockedBy((_db, site) => rmSync(record(site))), [['missing-evidence', null]]);
      assert.deepEqual(await blockedBy((_db, site) => writeFileSync(record(site), '{')), [['unreadable', null]]);
    },
  );

  test('a publication of another site; not where an adopted installation had another name', T, async () => {
    const add = (db) => addIntent(db, { id: 'op_x', intent: intentOf({ site: 'other' }) });
    assert.deepEqual(await blockedBy(add), [['other-site', 'op_x']]);
    const adopted = (db, site) => {
      add(db);
      bind(site, { adopted: true });
    };
    assert.deepEqual(await blockedBy(adopted), []);
  });

  test('a target without a valid release blocks, and does not take the place of the newest', T, async () => {
    const target = { generation: 99, site_release: 'sr_99' };
    const add = (db) => addIntent(db, { id: 'op_x', intent: intentOf({ target }) });
    const report = await reported((db) => {
      ordinaryHistory(db);
      add(db);
    });
    assert.deepEqual(blockers(report), [['missing-evidence', 'op_x']]);
    assert.equal(report.kept.newest.operations, 2);
  });

  test('a pending delivery that no link leads to a publication', T, async () => {
    const pending = { id: 'co_x', kind: 'publish', delivery: { state: 'pending' } };
    const unlinked = (db) => addCore(db, pending);
    assert.deepEqual(await blockedBy(unlinked), [['missing-evidence', 'co_x']]);
    const otherLink = (db) => {
      addCore(db, pending);
      addLink(db, 'co_x', 'content#4', 'attempt');
    };
    assert.deepEqual(await blockedBy(otherLink), [['missing-evidence', 'co_x']]);
    const unknownLink = (db) => {
      addCore(db, pending);
      addLink(db, 'co_x', 'op_p1', 'later-kind');
    };
    assert.deepEqual(await blockedBy(unknownLink), [
      ['unknown-kind', 'co_x'],
      ['missing-evidence', 'co_x'],
    ]);
  });

  test('a link to a publication from an operation whose record is gone', T, async () => {
    assert.deepEqual(await blockedBy((db) => addLink(db, 'co_gone', 'op_p1')), [['missing-evidence', 'co_gone']]);
    const withoutTable = (db) => {
      addLink(db, 'co_gone', 'op_p1');
      db.exec('DROP TABLE core_operations');
    };
    assert.deepEqual(await blockedBy(withoutTable), [['missing-evidence', 'co_gone']]);
  });

  test('a storage reset that stopped, although its operation has failed', T, async () => {
    const stopped = (done) => (db, site) => {
      for (const table of ['operations', 'invalidations', 'branch_operations']) db.exec(`DROP TABLE ${table}`);
      addCore(db, { id: 'co_reset', kind: 'site.reset-storage', state: 'failed' });
      rmSync(path.join(site.stateDir, 'site-binding.json'));
      const marker = { schema: 'site-reset-storage/1', site: site.id, done };
      writeFileSync(path.join(site.stateDir, 'reset-storage.json'), JSON.stringify(marker));
    };
    for (const done of [
      ['archive-state', 'clear-state'],
      ['archive-state', 'clear-state', 'clear-storage', 'bind'],
    ]) {
      assert.deepEqual(await blockedBy(stopped(done)), [['unfinished', null]]);
    }
  });

  test('many blockers are counted, and the first ones named', T, async () => {
    const report = await reported((db) => {
      for (let i = 0; i < 25; i++) addIntent(db, { id: `op_${i}`, state: 'prepared' });
    });
    assert.equal(report.blocked.total, 25);
    assert.equal(report.blocked.first.length, 10);
    assert.equal(report.kept.unclear.operations, 25);
  });
});

describe('old and damaged schemas', () => {
  test('absent tables and the later columns are absent history', T, async () => {
    const report = await reported((db) => {
      ordinaryHistory(db);
      for (const table of ['branch_operations', 'branch_history', 'purge_log', 'code_provenance', 'history', 'meta']) {
        db.exec(`DROP TABLE ${table}`);
      }
      db.exec('DROP TABLE core_operation_links; ALTER TABLE core_operations DROP COLUMN trace_id');
      db.exec('ALTER TABLE invalidations DROP COLUMN target; ALTER TABLE invalidations DROP COLUMN all_mutable');
    });
    assert.equal(report.blocked, null);
    assert.deepEqual(operations(report.removable), { previews: 1, publications: 1, syncs: 2 });
  });

  test('a database of syncs only, and an empty one', T, async () => {
    const syncs = await reported((db) => {
      addCore(db, { id: 'co_a' });
      db.exec('DROP TABLE operations; DROP TABLE invalidations');
    });
    assert.equal(syncs.blocked, null);
    assert.equal(syncs.removable.syncs.operations, 1);
    const { site } = await filled(() => {});
    rmSync(site.dbPath);
    writeFileSync(site.dbPath, '');
    const empty = await reportSite(site, () => NOW);
    assert.equal(empty.blocked, null);
    assert.equal(empty.withoutLists, 0);
  });

  test('links that are missing beside a pending delivery block the site; the sizes are told', T, async () => {
    const report = await reported((db) => {
      ordinaryHistory(db);
      addCore(db, { id: 'co_pending', kind: 'publish', delivery: { state: 'pending' } });
      db.exec('DROP TABLE core_operation_links');
    });
    assert.deepEqual(blockers(report), [['missing-evidence', 'co_pending']]);
    assert.ok(report.byAge[3].bytes > 0);
  });

  test('a missing table of refreshes, or a missing column that the rule needs, blocks the site', T, async () => {
    const refreshes = await reported((db) => {
      ordinaryHistory(db);
      db.exec('DROP TABLE invalidations');
    });
    assert.deepEqual(blockers(refreshes), [['missing-evidence', null]]);
    const column = await reported((db) => {
      ordinaryHistory(db);
      db.exec('ALTER TABLE operations DROP COLUMN updated_at');
    });
    assert.deepEqual(blockers(column), [['missing-evidence', null]]);
    assert.match(column.blocked.first[0].detail, /operations has no column updated_at/);
    assert.ok(column.stays.intents > 0);
    assert.equal(column.removable.syncs.operations, 2);
  });

  test('a file that is no database blocks the site, and the others are still reported', T, async () => {
    const { file, sites } = await project(mkdtempSync(path.join(tmp, 'site-')), ['broken', 'docs']);
    bind(sites.get('broken'));
    writeFileSync(sites.get('broken').dbPath, 'this is not a database, only a text of some length'.repeat(40));
    const db = await makeState(sites.get('docs'));
    ordinaryHistory(db);
    db.close();
    const ran = gc(file, ['--json']);
    assert.equal(ran.status, 0, ran.stderr);
    const [broken, docs] = JSON.parse(ran.stdout).sites;
    assert.deepEqual(blockers(broken), [['unreadable', null]]);
    assert.equal(broken.database, null);
    assert.equal(docs.blocked, null);
  });
});

/** Every file below `dir` but SQLite's `-shm`, with its bytes, mode, owner and time of change. */
function fingerprints(dir) {
  const names = readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
  const entries = names
    .filter((name) => !name.endsWith('-shm'))
    .map((name) => {
      const { mode, uid, gid, mtimeMs } = statSync(path.join(dir, name));
      if (statSync(path.join(dir, name)).isDirectory()) return [name, { mode, uid, gid }];
      const hash = createHash('sha256')
        .update(readFileSync(path.join(dir, name)))
        .digest('hex');
      return [name, { mode, uid, gid, mtimeMs, hash }];
    });
  return Object.fromEntries(entries);
}

/** Without the empty `-wal` that a reader may leave beside a database that nobody had open. */
function withoutNewEmptyLogs(before, now) {
  const empty = createHash('sha256').update('').digest('hex');
  const isNewLog = ([name, { hash }]) => name.endsWith('-wal') && !(name in before) && hash === empty;
  return Object.fromEntries(Object.entries(now).filter((entry) => !isNewLog(entry)));
}

const LATE_OPERATION = `INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at)
  VALUES ('op_late', 'preview', 'prepared', '{}', '${NOW.toISOString()}', '${NOW.toISOString()}')`;

/** A server's connection in a process of its own, whose last commit is still in the `-wal` file. */
async function openWriter(file) {
  const script = `const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec('PRAGMA wal_autocheckpoint = 0');
    db.exec(${JSON.stringify(LATE_OPERATION)});
    console.log('open');
    setInterval(() => db, 1000);`;
  const child = spawn(process.execPath, ['--no-warnings', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('exit', () => reject(new Error('the writer ended')));
  });
  return child;
}

describe('it changes nothing', () => {
  test('no byte of the state folder, with the database closed', T, async () => {
    const { dir, file } = await filled(ordinaryHistory);
    const before = fingerprints(dir);
    for (const args of [[], ['--json'], ['--site', 'docs']]) {
      const ran = gc(file, args);
      assert.equal(ran.status, 0, ran.stderr);
      assert.deepEqual(withoutNewEmptyLogs(before, fingerprints(dir)), before);
    }
  });

  test('no byte either while a server has it open, its `-wal` with a commit included', T, async () => {
    const { dir, file, site } = await filled(ordinaryHistory);
    const writer = await openWriter(site.dbPath);
    try {
      const before = fingerprints(dir);
      assert.ok(statSync(`${site.dbPath}-wal`).size > 0);
      const ran = gc(file, ['--json']);
      assert.equal(ran.status, 0, ran.stderr);
      // The operation that only the `-wal` file has is seen.
      assert.deepEqual(blockers(JSON.parse(ran.stdout).sites[0]), [['unfinished', 'op_late']]);
      assert.deepEqual(fingerprints(dir), before);
    } finally {
      writer.kill('SIGKILL');
    }
  });

  test('a server with its sites in a database: read without a new file, table or mode', T, async () => {
    const { dir, file, env } = await hostedServer();
    hosted.push(dir);
    closeSiteStores();
    const before = fingerprints(dir);
    const ran = gc(file, ['--json'], env);
    assert.equal(ran.status, 0, ran.stderr);
    assert.ok(JSON.parse(ran.stdout).sites.length > 0);
    assert.deepEqual(withoutNewEmptyLogs(before, fingerprints(dir)), before);
  });

  test('a server whose database of sites is missing is an error, and none is made', T, async () => {
    const { dir, file, env } = await hostedServer();
    hosted.push(dir);
    closeSiteStores();
    rmSync(path.dirname(serverDatabaseFile(file)), { recursive: true });
    const ran = gc(file, [], env);
    assert.equal(ran.status, 1, ran.stdout);
    assert.match(ran.stderr, /site store .* does not exist/);
    assert.equal(existsSync(path.dirname(serverDatabaseFile(file))), false);
  });
});

describe('the command', () => {
  test('the advice to recover names the configuration of this run as one word, and only when it can help', async () => {
    const { site } = await filled((db) => addIntent(db, { id: 'op_x', state: 'prepared' }));
    const report = await reportSite(site, () => NOW);
    const text = detailReportLines([report], { file: "/srv/it's here/foliwake.config.json", isNamed: true }).join('\n');
    assert.ok(text.includes(`--config '/srv/it'\\''s here/foliwake.config.json' --site docs`), text);
    const damaged = await reported((db) => addIntent(db, { id: 'op_x', kind: 'later-kind' }));
    assert.doesNotMatch(
      detailReportLines([damaged], { file: '/srv/a.json', isNamed: true }).join('\n'),
      /operation recover/,
    );
  });

  test('a configuration found in the folder: no command that would take it without asking for trust', T, async () => {
    const { dir, file } = await filled((db) => addIntent(db, { id: 'op_x', state: 'prepared' }));
    const env = {
      ...process.env,
      FOLIWAKE_CONFIG: '',
      FOLIWAKE_CONFIG_DIR: path.join(dir, 'home'),
      NODE_NO_WARNINGS: '1',
    };
    trustConfig(file, env);
    const options = { cwd: dir, encoding: 'utf8', timeout: 60_000, env };
    const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, 'operation', 'gc'], options);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /can bring an\s+interrupted publication LIVE/);
    assert.ok(stdout.includes(`${path.basename(file)} first; then run`), stdout);
    assert.doesNotMatch(stdout, /--config/);
  });

  test('the text: sizes, reasons, and that removing is not there yet', T, async () => {
    const { file } = await filled((db) => {
      ordinaryHistory(db);
      addCore(db, { id: 'co_x', kind: 'publish', state: 'unknown', finishedAt: null });
    });
    const { status, stdout, stderr } = gc(file);
    assert.equal(status, 0, stderr);
    assert.match(stdout, /^Site docs$/m);
    assert.match(stdout, /BLOCKED: as it is now, nothing of this site would go/);
    assert.match(stdout, /"co_x": publish is not finished \(unknown\)/);
    assert.match(stdout, /can bring an\s+interrupted publication LIVE, and it does not settle everything/);
    assert.ok(stdout.includes(`foliwake operation recover --config ${file} --site docs\n`), stdout);
    assert.match(stdout, /by age: 7 days \d+\.\d MB, 14 days .*, 30 days .*, 90 days /);
    assert.match(stdout, /With 90 days \(the default; there is no setting yet\): /);
    assert.match(stdout, /^Removing them is not there yet: this command only shows what could go\.$/m);
  });

  test('there is no --apply, and an unknown site is an error', T, async () => {
    const { file } = await filled(ordinaryHistory);
    const applied = gc(file, ['--apply']);
    assert.equal(applied.status, 2, applied.stdout);
    assert.match(applied.stderr, /Nonexistent flag: --apply/);
    const unknown = gc(file, ['--site', 'nobody']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown site "nobody"/);
  });
});
