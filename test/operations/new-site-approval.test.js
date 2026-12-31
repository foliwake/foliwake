// A site that the engine makes now has the default time approved without a question; every other one asks
// (src/operations/detail-removal/new-site.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { initializeSite } from '../../dist/admin/initialize.js';
import { createNewSite } from '../../dist/admin/new-site.js';
import { readProjectSnapshot } from '../../dist/admin/writes.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { openOperationTable } from '../../dist/core/operations/table.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { approveForNewSite } from '../../dist/operations/detail-removal/new-site.js';
import { markNewSite } from '../../dist/operations/detail-removal/new-site-mark.js';
import { claimFolders, releaseFolders } from '../../dist/operations/site-creation.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';
import { records, withDatabase } from './detail-apply-site.js';
import { addBranchOperation, addCore, addIntent, makeState, NOW, project } from './detail-removal-site.js';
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

  const marked = async (fill) => {
    const site = await siteWith(fill);
    markNewSite(site.stateDir, site.id);
    return site;
  };

  test('one with the mark of its creation, whatever has happened to it since', async () => {
    const synced = (db) => addCore(db, { id: 'co_sync', days: 40 });
    for (const fill of [null, () => {}, synced]) {
      const site = await marked(fill);
      approveForNewSite(site, BOUND, NOW);
      assert.deepEqual(approvalsOf(site), [['docs', '90']]);
    }
  });

  test('without the mark nothing is new: neither an empty folder nor the operations of an hour ago', async () => {
    const madeByAnotherVersion = (db) => addCore(db, { id: 'co_create', kind: 'create', days: 0.04 });
    for (const fill of [() => {}, madeByAnotherVersion]) {
      const site = await siteWith(fill);
      approveForNewSite(site, BOUND, NOW);
      assert.deepEqual(approvalsOf(site), []);
    }
  });

  test('the mark counts once, also when the bucket or the folder was bound before', async () => {
    for (const create of [
      { store: false, state: true },
      { store: true, state: false },
    ]) {
      const site = await marked(() => {});
      approveForNewSite(site, { create }, NOW);
      approveForNewSite(site, BOUND, NOW);
      assert.deepEqual(approvalsOf(site), []);
    }
  });

  test('the mark of another site, of another folder, or one that cannot be read', async () => {
    const copied = async (site) => {
      const from = await marked(null);
      cpSync(path.join(from.stateDir, 'new-site.json'), path.join(site.stateDir, 'new-site.json'));
    };
    const spoils = {
      'another site': (site) => markNewSite(site.stateDir, 'other'),
      'another folder': copied,
      damaged: (site) => writeFileSync(path.join(site.stateDir, 'new-site.json'), '{'),
    };
    for (const [name, spoil] of Object.entries(spoils)) {
      const site = await siteWith(() => {});
      await spoil(site);
      approveForNewSite(site, BOUND, NOW);
      assert.deepEqual(approvalsOf(site), [], name);
    }
  });

  test('a mark beside signs of a time before: an archive, a storage reset, a publication, a branch', async () => {
    const inFolder = {
      archive: (stateDir) => mkdirSync(path.join(stateDir, 'archive', 'reset-1'), { recursive: true }),
      reset: (stateDir) => writeFileSync(path.join(stateDir, 'reset-storage.json'), '{}'),
    };
    for (const [name, make] of Object.entries(inFolder)) {
      const site = await marked(() => {});
      make(site.stateDir);
      approveForNewSite(site, BOUND, NOW);
      assert.deepEqual(approvalsOf(site), [], name);
    }
    const inDatabase = {
      publication: (db) => addIntent(db, { id: 'op_1', days: 0 }),
      branch: (db) => addBranchOperation(db, { id: 'op_b' }),
    };
    for (const [name, fill] of Object.entries(inDatabase)) {
      const site = await marked(fill);
      approveForNewSite(site, BOUND, NOW);
      assert.deepEqual(approvalsOf(site), [], name);
    }
  });

  test('a decision that is there stays', async () => {
    const site = await marked(() => {});
    approve(site, 'forever');
    approveForNewSite(site, BOUND, NOW);
    assert.deepEqual(approvalsOf(site), [['docs', 'forever']]);
  });

  test('a database that cannot be written does not keep the site from being made', async () => {
    const site = await marked(null);
    approveForNewSite({ ...site, dbPath: root }, BOUND, NOW);
  });
});

describe('with a real site', T, () => {
  const endpointOf = (name) => pathToFileURL(path.join(root, name)).href;

  test('created in the dashboard: marked, and "Prepare storage" approves the default once', async () => {
    const made = await makeProject({ ids: ['p'], endpoint: endpointOf('prepared') });
    after(() => made.cleanup());
    const { sites } = JSON.parse(readFileSync(made.file, 'utf8'));
    const { revision } = await readProjectSnapshot(made.file);
    const entry = { ...sites[0], id: 'q', stateDir: './state-of-q', liveHosts: ['q.localhost'] };
    const storage = { ...entry.storage, bucket: 'foliwake-test-q' };
    const ctx = { file: made.file, env: process.env, create: false };
    await createNewSite(ctx, { revision, site: { ...entry, storage, previewBaseHost: 'preview.q.localhost' } });
    const site = (await loadProjectConfig({ file: made.file })).sites.get('q');
    assert.equal(existsSync(path.join(site.stateDir, 'new-site.json')), true);
    await ensureBucket(openStore(site.store), { create: true });
    assert.equal((await initializeSite(site)).state, 'initialized');
    assert.deepEqual(records(site).approvals, [['q', '90']]);
    assert.equal(existsSync(path.join(site.stateDir, 'new-site.json')), false);
  });

  test('created in the dashboard over a state folder with something in it: no mark', async () => {
    const made = await makeProject({ ids: ['o'], endpoint: endpointOf('over') });
    after(() => made.cleanup());
    const { sites } = JSON.parse(readFileSync(made.file, 'utf8'));
    const { revision } = await readProjectSnapshot(made.file);
    const stateDir = path.join(path.dirname(made.file), 'older');
    mkdirSync(stateDir);
    writeFileSync(path.join(stateDir, 'something'), '');
    const places = { stateDir, liveHosts: ['n.localhost'], previewBaseHost: 'preview.n.localhost' };
    const storage = { ...sites[0].storage, bucket: 'foliwake-test-n' };
    const site = { ...sites[0], ...places, id: 'n', storage };
    await createNewSite({ file: made.file, env: process.env, create: false }, { revision, site });
    assert.equal(existsSync(path.join(stateDir, 'new-site.json')), false);
  });

  test('a site that the configuration had all along has no mark: it is asked', async () => {
    const made = await makeProject({ ids: ['u'], endpoint: endpointOf('used') });
    after(() => made.cleanup());
    const site = (await loadProjectConfig({ file: made.file })).sites.get('u');
    (await openOperationTable(site.dbPath)).close();
    await ensureBucket(openStore(site.store), { create: true });
    assert.equal((await initializeSite(site)).state, 'initialized');
    assert.deepEqual(records(site).approvals, []);
  });

  test('its first code release approves the default; a storage reset approves nothing and keeps the look', async () => {
    const made = await makeProject({ ids: ['a'], endpoint: endpointOf('storage') });
    const runtime = createCliRuntime({ configFile: made.file, contentFolder: null, debug: false });
    after(() => made.cleanup());
    try {
      const core = createOperatorCaller(runtime);
      const finished = async ({ site, id }) => {
        const operation = await core.operations.wait({ site, id, until: 'commit', timeoutMs: 120_000 });
        assert.equal(operation.state, 'succeeded', JSON.stringify(operation.error));
      };
      const site = await runtime.siteSettings('a');
      markNewSite(site.stateDir, 'a');
      await finished(await core.code.prepare({ site: 'a' }));
      assert.deepEqual(records(site).approvals, [['a', '90']]);

      withDatabase(site, (db) => db.exec('DELETE FROM operation_retention'));
      markNewSite(site.stateDir, 'a'); // as if it had never been used
      await look(site, { now: () => new Date() });
      const before = noted(site);
      assert.notEqual(before, undefined);
      await finished(await core.sites.resetStorage({ site: 'a', confirm: 'a', allowWorkingFolder: true }));
      assert.deepEqual([records(site).approvals, noted(site)], [[], before]);
      assert.equal(existsSync(path.join(site.stateDir, 'new-site.json')), false);
    } finally {
      await closeCore(runtime);
    }
  });
});

test('a creation that claims its folders marks them; one that is refused takes the mark back', T, async () => {
  const folders = { stateDir: path.join(root, 'claimed', 'state'), codeRoot: path.join(root, 'claimed', 'code') };
  const mark = path.join(folders.stateDir, 'new-site.json');
  const claim = await claimFolders(folders, 'entry', 'docs');
  assert.equal(existsSync(mark), true);
  await claimFolders(folders, 'entry', 'docs'); // the same request again, after a stop
  await releaseFolders(folders, claim);
  assert.equal(existsSync(mark), true, 'the mark of the later claim stays');
  await releaseFolders(folders, await claimFolders(folders, 'entry', 'docs'));
  assert.equal(existsSync(folders.stateDir), false);
});
