// A site that the engine makes now has the default time approved without a question; every other one asks
// (src/operations/detail-removal/new-site.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { initializeSite } from '../../dist/admin/initialize.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { approveForNewSite } from '../../dist/operations/detail-removal/new-site.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';
import { records, withDatabase } from './detail-apply-site.js';
import { addBranchOperation, addCore, addIntent, addLink, makeState, NOW, project } from './detail-removal-site.js';
import { approve, look, noted } from './look-after-site.js';

const T = { timeout: 180_000 };
const BOUND = { create: { store: true, state: true } };
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-new-site-')));
after(() => {
  closeLocalStores();
  rmSync(root, { recursive: true, force: true });
});

describe('which site is new', T, () => {
  async function siteWith(fill = null) {
    const { sites } = await project(mkdtempSync(path.join(root, 'site-')));
    const site = sites.get('docs');
    if (fill === null) return site;
    const db = await makeState(site);
    fill(db);
    db.close();
    return site;
  }
  const approvalsOf = (site) => records(site).approvals;

  test('no database yet, or one that only made the site and has its first sync', async () => {
    const today = (db) => {
      addCore(db, { id: 'co_create', kind: 'create', days: 0.01, state: 'running', finishedAt: null });
      addCore(db, { id: 'co_sync', days: 0.01 });
    };
    for (const fill of [null, () => {}, today]) {
      const site = await siteWith(fill);
      approveForNewSite(site, BOUND, NOW);
      assert.deepEqual(approvalsOf(site), [['docs', '90']]);
    }
  });

  test('a bucket or a state folder that was bound before', async () => {
    for (const create of [
      { store: false, state: true },
      { store: true, state: false },
    ]) {
      const site = await siteWith(() => {});
      approveForNewSite(site, { create }, NOW);
      assert.deepEqual(approvalsOf(site), []);
    }
  });

  test('a database with a publication, a branch, an older operation, or a time that proves nothing', async () => {
    const fills = {
      publication: (db) => addIntent(db, { id: 'op_1', days: 0 }),
      branch: (db) => addBranchOperation(db, { id: 'op_b' }),
      older: (db) => addCore(db, { id: 'co_1', days: 2 }),
      ahead: (db) => addCore(db, { id: 'co_1', days: -1 }),
      'no time': (db) => {
        addCore(db, { id: 'co_1', days: 0 });
        db.exec("UPDATE core_operations SET started_at = 'today'");
      },
    };
    for (const [name, fill] of Object.entries(fills)) {
      const site = await siteWith(fill);
      approveForNewSite(site, BOUND, NOW);
      assert.deepEqual(approvalsOf(site), [], name);
    }
  });

  test('signs of an earlier installation in the folder: an archive, a storage reset', async () => {
    const signs = {
      archive: (stateDir) => mkdirSync(path.join(stateDir, 'archive', 'reset-1'), { recursive: true }),
      reset: (stateDir) => writeFileSync(path.join(stateDir, 'reset-storage.json'), '{}'),
    };
    for (const [name, make] of Object.entries(signs)) {
      const site = await siteWith((db) => addCore(db, { id: 'co_1', days: 0.01 }));
      make(site.stateDir);
      approveForNewSite(site, BOUND, NOW);
      assert.deepEqual(approvalsOf(site), [], name);
    }
  });

  test('signs of it in the database, also of today: a reset, a publication, another site', async () => {
    const add = (db, more) => addCore(db, { id: 'co_1', days: 0.01, ...more });
    const signs = {
      reset: (db) => add(db, { kind: 'site.reset-storage', state: 'failed' }),
      publication: (db) => add(db, { kind: 'publish' }),
      'another site': (db) => add(db, { site: 'other' }),
      'a link to a publication': (db) => addLink(db, 'co_1', 'op_gone'),
    };
    for (const [name, fill] of Object.entries(signs)) {
      const site = await siteWith(fill);
      approveForNewSite(site, BOUND, NOW);
      assert.deepEqual(approvalsOf(site), [], name);
    }
  });

  test('a decision that is there stays', async () => {
    const site = await siteWith(() => {});
    approve(site, 'forever');
    approveForNewSite(site, BOUND, NOW);
    assert.deepEqual(approvalsOf(site), [['docs', 'forever']]);
  });

  test('a database that cannot be written does not keep the site from being made', async () => {
    const site = await siteWith();
    approveForNewSite({ ...site, dbPath: root }, BOUND, NOW);
  });
});

describe('with a real site', T, () => {
  test('"Prepare storage" of the dashboard approves the default too, and a second time changes nothing', async () => {
    const made = await makeProject({ ids: ['p'], endpoint: pathToFileURL(path.join(root, 'prepared')).href });
    after(() => made.cleanup());
    const site = (await loadProjectConfig({ file: made.file })).sites.get('p');
    await ensureBucket(openStore(site.store), { create: true });
    assert.equal((await initializeSite(site)).state, 'initialized');
    assert.deepEqual(records(site).approvals, [['p', '90']]);
    withDatabase(site, (db) => db.exec('DELETE FROM operation_retention'));
    assert.equal((await initializeSite(site)).state, 'already-initialized');
    assert.deepEqual(records(site).approvals, []);
  });

  test('a storage reset that stopped after it emptied the storage, then "Prepare storage": it is asked', async () => {
    const made = await makeProject({ ids: ['r'], endpoint: pathToFileURL(path.join(root, 'stopped')).href });
    after(() => made.cleanup());
    const site = (await loadProjectConfig({ file: made.file })).sites.get('r');
    (await openOperationTable(site.dbPath)).close();
    const marker = { schema: 'site-reset-storage/1', done: ['archive-state', 'clear-state', 'clear-storage'] };
    writeFileSync(path.join(site.stateDir, 'reset-storage.json'), JSON.stringify(marker));
    await ensureBucket(openStore(site.store), { create: true });
    assert.equal((await initializeSite(site)).state, 'initialized');
    assert.deepEqual(records(site).approvals, []);
  });

  test('its first code release approves the default; a storage reset approves nothing and keeps the look', async () => {
    const made = await makeProject({ ids: ['a'], endpoint: pathToFileURL(path.join(root, 'storage')).href });
    const runtime = createCliRuntime({ configFile: made.file, contentFolder: null, debug: false });
    after(() => made.cleanup());
    try {
      const core = createOperatorCaller(runtime);
      const finished = async ({ site, id }) => {
        const operation = await core.operations.wait({ site, id, until: 'commit', timeoutMs: 120_000 });
        assert.equal(operation.state, 'succeeded', JSON.stringify(operation.error));
      };
      const site = await runtime.siteSettings('a');
      await finished(await core.code.prepare({ site: 'a' }));
      assert.deepEqual(records(site).approvals, [['a', '90']]);

      withDatabase(site, (db) => db.exec('DELETE FROM operation_retention'));
      await look(site, { now: () => new Date() });
      const before = noted(site);
      assert.notEqual(before, undefined);
      await finished(await core.sites.resetStorage({ site: 'a', confirm: 'a', allowWorkingFolder: true }));
      assert.deepEqual([records(site).approvals, noted(site)], [[], before]);
    } finally {
      await closeCore(runtime);
    }
  });
});
