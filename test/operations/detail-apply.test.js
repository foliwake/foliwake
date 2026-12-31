// The removal of the lists of old operations (src/operations/detail-removal/cleaning.ts): what goes, what is written
// about it, and that a stop, another process or a changed setting never leaves more removed than was approved.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';

import { appliedLines } from '../../dist/cli/render/operation-gc.js';
import { configLockOf } from '../../dist/admin/config-file.js';
import { makeCleaningTables } from '../../dist/operations/detail-removal/records.js';
import { clearStateTables } from '../../dist/operations/storage-reset.js';
import { createPublisher } from '../../dist/publish/index.js';
import { backupDataDir, restoreDataDir } from '../../dist/server/data-backup.js';
import { withFileLock } from '../../dist/shared/file-lock.js';
import { sleep } from '../../dist/shared/sleep.js';
import { breakStateLock, createStateLock } from '../../dist/shared/state-lock.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { serverDatabaseFile } from '../../dist/sites/store/open.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { bind, NOW, addCore, addIntent, addRefresh, intentOf, makeState } from './detail-removal-site.js';
import {
  DUE,
  apply,
  applyInProcess,
  assertWholeBatches,
  dueHistory,
  filledSite,
  operationRows,
  records,
  removedIds,
  seenOf,
  setKeepDays,
  shownOf,
  withDatabase,
} from './detail-apply-site.js';

const T = { timeout: 120_000 };
const COMMITS = 1 + DUE.length + 1; // the approval, a batch for each operation, the end
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-detail-apply-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const filled = (fill) => filledSite(tmp, fill);

/** Calls `work` after the commit with this number, counted from 0: the approval is the first. */
function afterCommit(number, work) {
  let commits = 0;
  return (_name, when) => {
    if (when === 'after' && commits++ === number) work();
  };
}

describe('what goes', T, () => {
  test('the lists of what is due, whole rows of the journal, and every time as it was', async () => {
    const { site } = await filled();
    const before = operationRows(site);
    const seen = await seenOf(site);
    const { shown } = seen;
    const result = await apply(site, { seen });
    const { removable } = shown;
    assert.equal(result.ended, 'done');
    assert.deepEqual(result.removed, {
      previews: 3,
      publications: 1,
      syncs: 2,
      bytes: removable.previews.bytes + removable.publications.bytes + removable.syncs.bytes,
      batches: 6,
    });
    assert.deepEqual(removedIds(site), DUE);
    assert.deepEqual(
      operationRows(site).map(({ id, at }) => [id, at]),
      before.map(({ id, at }) => [id, at]),
    );
    const { approvals, runs } = records(site);
    assert.deepEqual(approvals, [['docs', '90']]);
    const [{ id: _id, started_at: _start, last_batch_at: _last, ended_at: _end, ...run }] = runs;
    assert.deepEqual(run, {
      site: 'docs',
      keep_days: '90',
      cut_off: shown.cutOff,
      started_by: 'operator:test',
      ...result.removed,
      ended: 'done',
    });
    assertWholeBatches(site);
  });

  test('all else of a row stays, also a field that this version does not know', async () => {
    const { site } = await filled((db) => {
      addIntent(db, { id: 'op_1', intent: intentOf({ generation: 1, later_field: { a: [1] } }) });
      addIntent(db, { id: 'op_2', intent: intentOf({ generation: 2 }) });
    });
    const bodyOf = () => JSON.parse(operationRows(site)[0].body);
    const { selected: _selected, snapshot: _snapshot, ...facts } = bodyOf();
    await apply(site);
    assert.deepEqual(bodyOf(), facts);
    assert.deepEqual(facts.later_field, { a: [1] });
  });

  test('a second run finds nothing, and changes no operation', async () => {
    const { site } = await filled();
    await apply(site);
    const before = operationRows(site);
    const again = await apply(site);
    assert.deepEqual([again.ended, again.removed.batches], ['done', 0]);
    assert.deepEqual(operationRows(site), before);
    const report = await shownOf(site);
    assert.equal(report.approval.keepDays, 90);
    assert.equal(report.lastCleaning.ended, 'done');
    assert.equal(report.lastCleaning.batches, 0);
    assert.equal(report.byAge.at(-1).operations, 0);
  });

  test('only what was shown goes: what becomes old enough or replaced since waits for the next run', async () => {
    const { site } = await filled();
    const seen = await seenOf(site);
    const nextPreview = (db) => {
      addIntent(db, { id: 'op_p5', days: 0, intent: intentOf({ generation: 5 }) });
      addCore(db, { id: 'co_restored', days: 400 });
    };
    withDatabase(site, nextPreview);
    assert.equal((await apply(site, { seen })).ended, 'done');
    assert.deepEqual(removedIds(site), DUE, 'op_p4 is not the newest any more, but nobody was told of it');
    assert.equal((await apply(site)).ended, 'done');
    assert.deepEqual(removedIds(site), [...DUE, 'co_restored', 'op_p4'].sort());
    const empty = await seenOf(site);
    withDatabase(site, (db) => addCore(db, { id: 'co_later', days: 400 }));
    assert.equal((await apply(site, { seen: empty })).removed.batches, 0);
  });

  test('what was shown and is needed when its turn comes keeps its lists', async () => {
    const { site } = await filled();
    const hold = () => withDatabase(site, (db) => addRefresh(db, 'op_p2'));
    const { ended, removed } = await apply(site, { onCommit: afterCommit(1, hold) });
    assert.deepEqual([ended, removed.batches], ['done', DUE.length - 1]);
    assert.deepEqual(
      removedIds(site),
      DUE.filter((id) => id !== 'op_p2'),
    );
  });

  test('batches are limited by rows and by bytes; a larger row goes alone', async () => {
    for (const [limits, batches] of [
      [{ rows: 4, bytes: 1e9 }, 2],
      [{ rows: 100, bytes: 1 }, 6],
      [undefined, 1],
    ]) {
      const { site } = await filled();
      const { removed } = await apply(site, { limits });
      assert.equal(removed.batches, batches);
      assert.deepEqual(removedIds(site), DUE);
    }
  });

  test('the approval is written also when nothing is due', async () => {
    const { site } = await filled((db) => addCore(db, { id: 'co_young', days: 1 }));
    assert.equal((await apply(site)).ended, 'done');
    assert.deepEqual(records(site).approvals, [['docs', '90']]);
  });

  test('"forever" is approved, and nothing goes; a time approved later replaces it', async () => {
    const { file, site } = await filled();
    setKeepDays(file, 'forever');
    site.operationDetails = { keepDays: 'forever' };
    const result = await apply(site);
    assert.deepEqual([result.ended, result.approved, result.removed.batches], ['done', 'forever', 0]);
    assert.deepEqual(records(site), { approvals: [['docs', 'forever']], runs: [] });
    assert.deepEqual(removedIds(site), []);
    setKeepDays(file, 90);
    site.operationDetails = { keepDays: 90 };
    await apply(site);
    assert.deepEqual(records(site).approvals, [['docs', '90']]);
    assert.deepEqual(removedIds(site), DUE);
  });
});

describe('a stop', T, () => {
  for (const when of ['before', 'after']) {
    test(`killed right ${when} each commit: whole batches, a true journal, and a run that goes on`, async () => {
      for (let commit = 0; commit < COMMITS; commit++) {
        const { file, site } = await filled();
        const seen = await seenOf(site);
        const { signal } = await applyInProcess({ file, seen, kill: { commit, when } });
        assert.equal(signal, 'SIGKILL');
        const done = when === 'after' ? commit : commit - 1; // the last commit that took place
        assert.equal(records(site).approvals.length, done >= 0 ? 1 : 0);
        assert.equal(removedIds(site).length, Math.min(Math.max(done, 0), DUE.length));
        assertWholeBatches(site);
        const { ended } = await apply(site);
        assert.equal(ended, 'done');
        assert.deepEqual(removedIds(site), DUE);
        assertWholeBatches(site);
      }
    });
  }

  test('a run that was killed is told in the next report', async () => {
    const { file, site } = await filled();
    await applyInProcess({ file, seen: await seenOf(site), kill: { commit: 2, when: 'after' } });
    const { lastCleaning } = await shownOf(site);
    assert.deepEqual([lastCleaning.ended, lastCleaning.batches], [null, 2]);
  });

  test('a run that the journal does not have any more removes nothing more', async () => {
    const { site } = await filled();
    const lose = () => withDatabase(site, (db) => db.exec('DELETE FROM operation_cleanings'));
    const { ended, removed, reason } = await apply(site, { onCommit: afterCommit(1, lose) });
    assert.deepEqual([ended, removed.batches], ['failed', 1]);
    assert.match(reason, /journal/);
    assert.equal(removedIds(site).length, 1);
  });

  test('a signal ends it after the batch that is being done', async () => {
    const { site } = await filled();
    const stop = new AbortController();
    const onCommit = afterCommit(2, () => stop.abort());
    const { ended, removed } = await apply(site, { signal: stop.signal, onCommit });
    assert.deepEqual([ended, removed.batches], ['stopped', 2]);
    assert.equal(records(site).runs[0].ended, 'stopped');
    assertWholeBatches(site);
  });

  test('no room on the disk, wherever it ends: the reason is told, and what is there is whole', async () => {
    const seen = new Set();
    for (let blocks = 8; blocks <= 1024; blocks *= 2) {
      const { file, site } = await filled();
      const { result } = await applyInProcess({ file, seen: await seenOf(site) }, { blocks });
      seen.add(result.ended);
      if (result.ended !== 'done') assert.match(result.reason, /disk/);
      assert.equal(removedIds(site).length, result.removed.batches);
      assertWholeBatches(site);
      await apply(site);
      assert.deepEqual(removedIds(site), DUE);
    }
    assert.ok(seen.has('failed') && seen.has('done'), [...seen].join());
  });
});

describe('others at work', T, () => {
  test('two processes at once: each operation is reduced once, and both journals are true', async () => {
    const { file, site } = await filled();
    const seen = await seenOf(site);
    const runs = await Promise.all([1, 2].map(() => applyInProcess({ file, seen, pauseMs: 5 })));
    assert.deepEqual(
      runs.map(({ result }) => result.ended),
      ['done', 'done'],
    );
    assert.equal(runs[0].result.removed.batches + runs[1].result.removed.batches, DUE.length);
    assert.deepEqual(removedIds(site), DUE);
    assertWholeBatches(site);
  });

  /** Ways in which another process keeps the site busy; each answers how to let go. */
  const HOLDERS = {
    'a write transaction': async ({ site }) => {
      const db = new DatabaseSync(site.dbPath);
      db.exec('BEGIN IMMEDIATE');
      return async () => db.isOpen && db.close();
    },
    'the state lease': async ({ site }) => {
      const db = new DatabaseSync(site.dbPath);
      const { promise, resolve } = Promise.withResolvers();
      const held = createStateLock(db).run('another command', () => promise);
      return async () => {
        resolve();
        await held;
        if (db.isOpen) db.close();
      };
    },
    'the lock of the configuration': async ({ file }) => {
      const { promise, resolve } = Promise.withResolvers();
      const entered = Promise.withResolvers();
      const held = withFileLock(configLockOf(file), async () => {
        entered.resolve();
        await promise;
      });
      await entered.promise;
      return async () => {
        resolve();
        await held;
      };
    },
  };
  for (const [name, hold] of Object.entries(HOLDERS)) {
    test(`${name}: it waits for its turn, and gives up without a change when that does not come`, async () => {
      const made = await filled();
      const seen = await seenOf(made.site);
      const letGo = await hold(made);
      try {
        const refused = await apply(made.site, { seen, patienceMs: 100 });
        assert.deepEqual([refused.ended, refused.approved], ['busy', null]);
        const waiting = apply(made.site, { seen });
        await sleep(500);
        await letGo();
        assert.equal((await waiting).ended, 'done');
      } finally {
        await letGo();
      }
      assert.deepEqual(removedIds(made.site), DUE);
      assert.equal(records(made.site).runs.length, 1);
    });
  }

  test('busy after some batches: it does not say that nothing was changed, and tells the approval', async () => {
    const { site } = await filled();
    const db = new DatabaseSync(site.dbPath);
    const { promise, resolve } = Promise.withResolvers();
    let held;
    const take = () => setImmediate(() => (held = createStateLock(db).run('publish', () => promise)));
    try {
      const result = await apply(site, { onCommit: afterCommit(2, take), patienceMs: 100, pauseMs: 20 });
      assert.deepEqual([result.ended, result.approved, result.removed.batches], ['busy', 90, 2]);
      const config = { file: '/srv/foliwake.config.json', isNamed: true };
      const text = appliedLines(result, { site: 'docs', database: null, config }).join('\n');
      assert.match(text, /^Not finished: the site is busy: publish works on it since 2.*, process \d+ on /);
      assert.match(text, /^Approved for this site: 90 days, as the shortest time\.$/m);
      assert.match(text, /^Removed the lists of /m);
      assert.doesNotMatch(text, /[Nn]othing was|break-lock/);
    } finally {
      resolve();
      await held;
      db.close();
    }
    assertWholeBatches(site);
  });

  test('a reader that stays open sees the site as it was; the cleaning goes on beside it', async () => {
    const { site } = await filled();
    const reader = new DatabaseSync(site.dbPath, { readOnly: true });
    const marked = () =>
      reader.prepare('SELECT count(*) AS n FROM operations WHERE details_removed_at IS NOT NULL').get().n;
    try {
      reader.exec('BEGIN');
      assert.equal(marked(), 0);
      assert.equal((await apply(site)).ended, 'done');
      assert.equal(marked(), 0);
      reader.exec('COMMIT');
      assert.equal(marked(), 4);
    } finally {
      reader.close();
    }
    assertWholeBatches(site);
  });

  test('work that began between two batches blocks the rest, and is named', async () => {
    const { site } = await filled();
    const begin = () =>
      withDatabase(site, (db) => addCore(db, { id: 'co_new', kind: 'publish', state: 'running', finishedAt: null }));
    const { ended, removed, blocked } = await apply(site, { onCommit: afterCommit(2, begin) });
    assert.deepEqual([ended, removed.batches], ['blocked', 2]);
    assert.deepEqual([blocked.total, blocked.first[0].operation], [1, 'co_new']);
    assertWholeBatches(site);
  });
});

describe('the setting and the approval', T, () => {
  test('a setting that changed after it was shown: no approval, nothing removed', async () => {
    const { file, site } = await filled();
    const seen = await seenOf(site);
    for (const keepDays of [7, 91, 'forever']) {
      setKeepDays(file, keepDays);
      const result = await apply(site, { seen });
      assert.deepEqual([result.ended, result.approved], ['setting-changed', null]);
      assert.match(result.reason, new RegExp(`keepDays is ${keepDays} now, not 90`));
    }
    assert.deepEqual(records(site), { approvals: [], runs: [] });
    assert.deepEqual(removedIds(site), []);
  });

  test('a setting that changes between two batches ends the run, also when it becomes shorter', async () => {
    for (const keepDays of [7, 'forever']) {
      const { file, site } = await filled();
      const { ended, removed } = await apply(site, { onCommit: afterCommit(2, () => setKeepDays(file, keepDays)) });
      assert.deepEqual([ended, removed.batches], ['setting-changed', 2]);
      assert.equal(records(site).runs[0].ended, 'setting-changed');
      assert.equal(removedIds(site).length, 2);
    }
  });

  test('a setting that cannot be read, or a site that is gone, removes nothing', async () => {
    const { file, site } = await filled();
    const seen = await seenOf(site);
    const broken = ['{', JSON.stringify({ version: 1, sites: [] })];
    broken.push(JSON.stringify({ version: 1, sites: [{ id: 'docs', operationDetails: { keepDays: 1 } }] }));
    for (const text of broken) {
      writeFileSync(file, text);
      assert.equal((await apply(site, { seen })).ended, 'failed');
    }
    assert.deepEqual(records(site), { approvals: [], runs: [] });
  });

  test('while a batch is being done, the configuration cannot be changed', async () => {
    const { file, site } = await filled();
    const refused = [];
    const onCommit = (_name, when) => {
      if (when !== 'before') return;
      const lock = new DatabaseSync(configLockOf(file));
      try {
        lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
      } catch (error) {
        refused.push(error.message);
      } finally {
        lock.close();
      }
    };
    assert.equal((await apply(site, { onCommit })).ended, 'done');
    assert.equal(refused.length, COMMITS);
  });

  /** The site of `filled`, its entry in a server's database of sites instead of the file. */
  async function stored() {
    const made = await filled();
    const { sites, ...settings } = JSON.parse(readFileSync(made.file, 'utf8'));
    const store = new SqliteSiteStore(serverDatabaseFile(made.file));
    store.close();
    const server = new DatabaseSync(serverDatabaseFile(made.file));
    server.exec('PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = 0');
    server
      .prepare("INSERT INTO sites (id, org, entry, revision, created_at, updated_at) VALUES ('docs', 'o', ?, 1, 0, 0)")
      .run(JSON.stringify(sites[0]));
    writeFileSync(made.file, JSON.stringify({ ...settings, siteStore: { kind: 'sqlite' } }));
    const set = (keepDays) =>
      server.prepare('UPDATE sites SET entry = ?').run(JSON.stringify({ ...sites[0], operationDetails: { keepDays } }));
    return { ...made, server, set };
  }

  test('a server’s database of sites: held during each batch, and a change between two ends the run', async () => {
    const { site, server, set } = await stored();
    try {
      const refused = [];
      const change = afterCommit(2, () => setImmediate(set, 7)); // when the batch has let go
      const onCommit = (name, when) => {
        if (when === 'before') {
          assert.throws(() => set(8), /locked/);
          refused.push(name);
        }
        change(name, when);
      };
      const { ended, removed } = await apply(site, { onCommit });
      assert.deepEqual([ended, removed.batches, refused.length], ['setting-changed', 2, 3]);
    } finally {
      server.close();
    }
  });

  test('a decision made since it was shown is not overwritten; the same one again is harmless', async () => {
    const decide = (site, days) => {
      const values = `'docs', '${days}', 'operator:other', '2026-06-30'`;
      const sql = `INSERT OR REPLACE INTO operation_retention VALUES (${values})`;
      withDatabase(site, (db) => {
        makeCleaningTables(db);
        db.exec(sql);
      });
    };
    for (const [earlier, meanwhile] of [
      [null, 'forever'],
      [null, 7],
      [90, 'forever'],
      ['forever', 30],
    ]) {
      const { site } = await filled();
      if (earlier !== null) decide(site, earlier);
      const seen = await seenOf(site);
      decide(site, meanwhile);
      const { ended, approved } = await apply(site, { seen });
      assert.deepEqual([ended, approved], ['approval-changed', null]);
      assert.deepEqual(records(site), { approvals: [['docs', String(meanwhile)]], runs: [] });
      assert.deepEqual(removedIds(site), []);
    }
    const { site } = await filled();
    const seen = await seenOf(site);
    decide(site, 90);
    assert.equal((await apply(site, { seen })).ended, 'done');
  });

  test('another state folder or storage for the site in the configuration: nothing goes', async () => {
    const changes = [
      { stateDir: './state/other' },
      { storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'other' } },
    ];
    for (const change of changes) {
      const { file, site } = await filled();
      const config = JSON.parse(readFileSync(file, 'utf8'));
      Object.assign(config.sites[0], change);
      const write = () => writeFileSync(file, JSON.stringify(config));
      const { ended, reason, removed } = await apply(site, { onCommit: afterCommit(1, write) });
      assert.deepEqual([ended, removed.batches], ['failed', 1]);
      assert.match(reason, /the configuration names another (state folder|storage) for site docs now/);
    }
  });

  test('another approval between two batches ends the run', async () => {
    const { site } = await filled();
    const replace = () => withDatabase(site, (db) => db.exec("UPDATE operation_retention SET keep_days = 'forever'"));
    const { ended, removed } = await apply(site, { onCommit: afterCommit(1, replace) });
    assert.deepEqual([ended, removed.batches], ['approval-changed', 1]);
  });
});

describe('a state folder that is not as it was', T, () => {
  /** Two old previews, their site as `named`, in a folder without a record of its site. */
  async function unbound(named) {
    const made = await filled((db) => {
      for (const generation of [1, 2]) {
        addIntent(db, { id: `op_${generation}`, intent: intentOf({ generation, ...named }) });
      }
    });
    rmSync(path.join(made.site.stateDir, 'site-binding.json'));
    return made;
  }

  for (const [name, named, reasons] of [
    ['another site’s publications', { site: 'other' }, ['other-site', 'other-site']],
    ['publications that name no site', {}, ['missing-evidence']],
  ]) {
    test(`no record of its site, and ${name}: they keep their lists, with a storage and without`, async () => {
      const { file, site } = await unbound(named);
      const local = { ...site, storageTarget: null };
      for (const one of [site, local]) {
        if (one === local) {
          const config = JSON.parse(readFileSync(file, 'utf8'));
          delete config.sites[0].storage;
          writeFileSync(file, JSON.stringify(config));
        }
        const { blocked } = await shownOf(one);
        assert.deepEqual(
          blocked.first.map(({ reason }) => reason),
          reasons,
        );
        assert.equal((await apply(one)).ended, 'blocked');
      }
      assert.deepEqual(removedIds(site), []);
    });
  }

  test('it belongs to another site since it was shown: not even an approval is written', async () => {
    const { site } = await filled();
    const seen = await seenOf(site);
    bind(site, { site: 'other' });
    const { ended, approved, blocked } = await apply(site, { seen });
    assert.deepEqual([ended, approved, blocked.first[0].reason], ['blocked', null, 'other-site']);
    assert.deepEqual(records(site), { approvals: [], runs: [] });
  });

  test('it belongs to another site now: nothing more goes', async () => {
    const { site } = await filled();
    const { ended, removed, blocked } = await apply(site, {
      onCommit: afterCommit(1, () => bind(site, { site: 'other' })),
    });
    assert.deepEqual([ended, removed.batches, blocked.first[0].reason], ['blocked', 1, 'other-site']);
  });

  test('a storage reset keeps the approval and the journal; while it is unfinished, nothing goes', async () => {
    const { site } = await filled();
    const seen = await seenOf(site);
    await apply(site, { seen });
    const before = records(site);
    withDatabase(site, clearStateTables);
    assert.deepEqual(records(site), before);
    const marker = path.join(site.stateDir, 'reset-storage.json');
    writeFileSync(marker, JSON.stringify({ schema: 'site-reset-storage/1', site: 'docs', done: ['archive-state'] }));
    assert.equal((await apply(site, { seen })).ended, 'blocked');
    rmSync(marker);
    (await makeState(site)).close();
    assert.equal((await apply(site)).ended, 'done');
  });

  test('a backup from before brings back the lists, one from after the approval', async () => {
    const { dir, site } = await filled();
    const archives = ['before', 'after'].map((name) => path.join(tmp, `${path.basename(dir)}-${name}.tar.gz`));
    const whole = operationRows(site);
    await backupDataDir(dir, archives[0]);
    await apply(site);
    const cleaned = { rows: operationRows(site), records: records(site) };
    await backupDataDir(dir, archives[1]);
    const restored = async (archive) => {
      const target = mkdtempSync(path.join(tmp, 'restored-'));
      await restoreDataDir(target, archive);
      const at = (place) => path.join(target, path.relative(dir, place));
      const configFile = at(site.configFile);
      return { ...site, configFile, stateDir: at(site.stateDir), dbPath: at(site.dbPath) };
    };
    const older = await restored(archives[0]);
    assert.deepEqual(operationRows(older), whole);
    assert.deepEqual(records(older), { approvals: [], runs: [] });
    assert.equal((await apply(older)).ended, 'done');
    assert.deepEqual(removedIds(older), DUE);
    const newer = await restored(archives[1]);
    assert.deepEqual({ rows: operationRows(newer), records: records(newer) }, cleaned);
    assert.equal((await apply(newer)).removed.batches, 0);
  });

  test('a backup while the lists go: whole batches, a true journal, and the rest goes once restored', async () => {
    const { dir, file, site } = await filled();
    const seen = await seenOf(site);
    const archive = path.join(tmp, `${path.basename(dir)}-during.tar.gz`);
    const running = applyInProcess({ file, seen, pauseMs: 300 });
    while (records(site).runs[0]?.batches !== 2) await sleep(10);
    await backupDataDir(dir, archive);
    assert.equal((await running).result.ended, 'done');
    const target = mkdtempSync(path.join(tmp, 'during-'));
    await restoreDataDir(target, archive);
    const { sites } = await loadProjectConfig({ file: path.join(target, path.basename(file)), env: {} });
    const restored = sites.get('docs');
    const before = removedIds(restored).length;
    assert.ok(before >= 2 && before < DUE.length, `${before} without lists`);
    assertWholeBatches(restored);
    const { approvals, runs } = records(restored);
    assert.deepEqual([approvals, runs.length, runs[0].ended], [[['docs', '90']], 1, null]);
    assert.equal((await apply(restored)).ended, 'done');
    assert.deepEqual(removedIds(restored), DUE);
    assertWholeBatches(restored);
  });

  test('a backup with the lock of a running cleaning, restored on another computer: freed, and finished', async () => {
    const { dir, file, site } = await filled();
    const archive = path.join(tmp, `${path.basename(dir)}-locked.tar.gz`);
    const holderIn = (one) => withDatabase(one, (db) => db.prepare('SELECT host, command FROM state_lock').get());
    const folder = mkdtempSync(path.join(tmp, 'hold-'));
    const running = applyInProcess({ file, seen: await seenOf(site), hold: { commit: 3, folder } });
    try {
      while (!existsSync(path.join(folder, 'held'))) await sleep(10);
      await backupDataDir(dir, archive);
    } finally {
      writeFileSync(path.join(folder, 'go'), '');
    }
    assert.equal((await running).result.ended, 'done');
    const target = mkdtempSync(path.join(tmp, 'locked-'));
    await restoreDataDir(target, archive);
    const { sites } = await loadProjectConfig({ file: path.join(target, path.basename(file)), env: {} });
    const restored = sites.get('docs');
    assert.equal(holderIn(restored).command, 'operation gc');
    assert.equal(removedIds(restored).length, 2);
    withDatabase(restored, (db) => db.exec("UPDATE state_lock SET host = 'the-old-computer'"));

    const refused = await apply(restored, { patienceMs: 100 });
    assert.deepEqual([refused.ended, refused.approved, refused.isLockForeign], ['busy', null, true]);
    assert.match(refused.reason, /operation gc works on it since .* on the-old-computer$/);
    withDatabase(restored, breakStateLock);
    const publisher = await createPublisher({ store: createMemoryStore(), dbPath: restored.dbPath, cwd: target });
    try {
      assert.deepEqual((await publisher.recover()).operations, [], 'work under the lock goes on');
    } finally {
      publisher.close();
    }
    assert.equal((await apply(restored)).ended, 'done');
    assert.deepEqual(removedIds(restored), DUE);
    assertWholeBatches(restored);
  });

  test('its record goes away between the look and the yes: no approval is written', async () => {
    const { site } = await filled();
    const seen = await seenOf(site);
    rmSync(path.join(site.stateDir, 'site-binding.json'));
    const { ended, approved, blocked } = await apply(site, { seen });
    assert.deepEqual([ended, approved, blocked.first[0].reason], ['blocked', null, 'missing-evidence']);
    assert.deepEqual(records(site), { approvals: [], runs: [] });
  });

  test('a record that became one of another site, in the same length: each body is looked at once more', async () => {
    const { site } = await filled((db) => {
      for (const generation of [1, 2, 3]) {
        const intent = intentOf({ generation, site: 'docs' });
        addIntent(db, { id: `op_${generation}`, days: 200 - generation, intent });
      }
    });
    const sql = `UPDATE operations SET intent = replace(intent, '"site":"docs"', '"site":"othr"')
      WHERE operation_id = 'op_2'`;
    const rename = () => withDatabase(site, (db) => db.exec(sql));
    const { ended, reason } = await apply(site, { onCommit: afterCommit(1, rename) });
    assert.equal(ended, 'failed');
    assert.match(reason, /op_2 is not what was read before/);
    assert.deepEqual(removedIds(site), ['op_1']);
  });

  test('the report is of one moment: a cleaning that ends while it is made is in all of it, or in none', async () => {
    const { site } = await filled();
    const { prepare } = DatabaseSync.prototype;
    let changed = false;
    DatabaseSync.prototype.prepare = function (sql) {
      if (!changed && sql.includes('FROM operation_retention')) {
        changed = true;
        withDatabase(site, (db) => {
          makeCleaningTables(db);
          db.exec("INSERT INTO operation_retention VALUES ('docs', '30', 'operator:other', '2026-06-30')");
        });
      }
      return prepare.call(this, sql);
    };
    withDatabase(site, makeCleaningTables);
    try {
      assert.equal((await shownOf(site)).approval, null, 'not the approval that came after the operations were read');
    } finally {
      DatabaseSync.prototype.prepare = prepare;
    }
    assert.ok(changed);
    assert.equal((await shownOf(site)).approval.keepDays, 30);
  });

  test('a database from before the columns and tables: they are added, and the lists go', async () => {
    const { site } = await filled((db) => {
      dueHistory(db);
      for (const table of ['operations', 'core_operations']) {
        db.exec(`ALTER TABLE ${table} DROP COLUMN details_removed_at`);
      }
    });
    assert.equal((await apply(site)).ended, 'done');
    assert.deepEqual(removedIds(site), DUE);
  });

  test('the age counts from the moment that was shown', async () => {
    const { site } = await filled((db) => addCore(db, { id: 'co_edge', days: 89 }));
    assert.equal((await apply(site)).removed.syncs, 0);
    const later = await seenOf(site, new Date(NOW.getTime() + 2 * 864e5));
    assert.equal((await apply(site, { seen: later })).removed.syncs, 1);
  });
});
