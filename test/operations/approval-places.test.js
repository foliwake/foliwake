// Nothing is removed from a site before a person has said yes to it, so an approval has one way into the database: the
// yes of a person, through the engine of the removal, and never into the database of another site.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { initializeSite } from '../../dist/admin/initialize.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { sleep } from '../../dist/shared/sleep.js';
import { createStateLock } from '../../dist/shared/state-lock.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { closeLocalStores, ensureBucket, openStore } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';
import { apply, filledSite, records, removedIds, seenOf } from './detail-apply-site.js';
import { addCore, addIntent, intentOf } from './detail-removal-site.js';
import { look, noted } from './look-after-site.js';

const T = { timeout: 180_000 };
const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const FILES = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
const filesWith = (pattern) => FILES.filter((file) => pattern.test(readFileSync(path.join(SRC, file), 'utf8'))).sort();

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'foliwake-approvals-')));
after(() => {
  closeLocalStores();
  rmSync(root, { recursive: true, force: true });
});

describe('the places that write an approval', () => {
  test('one module has the table, and only the removal writes into it', () => {
    assert.deepEqual(filesWith(/operation_retention/), ['operations/detail-removal/records.ts']);
    const writers = ['operations/detail-removal/cleaning.ts', 'operations/detail-removal/records.ts'];
    assert.deepEqual(filesWith(/\bwriteApproval\b/), writers);
  });

  test('the removal is started by the command, by the dashboard, and by the server, which approves nothing', () => {
    const decide = 'operations/detail-removal/decide.ts';
    const starters = ['cli/commands/operation/gc.ts', decide, 'operations/detail-removal/look-after.ts'];
    assert.deepEqual(filesWith(/\{[^}]*\bcleanSite\b[^}]*\}\s*(=|from)/), starters);
    assert.match(readFileSync(path.join(SRC, starters[2]), 'utf8'), /const run = \{[^}]*\bautomaticKeepDays\b/);
  });
});

describe('making a site approves nothing', T, () => {
  const endpointOf = (name) => pathToFileURL(path.join(root, name)).href;

  test('"Prepare storage" of the dashboard, also when it is repeated', async () => {
    const made = await makeProject({ ids: ['p'], endpoint: endpointOf('prepared') });
    after(() => made.cleanup());
    const site = (await loadProjectConfig({ file: made.file })).sites.get('p');
    await ensureBucket(openStore(site.store), { create: true });
    for (const state of ['initialized', 'already-initialized']) {
      assert.equal((await initializeSite(site)).state, state);
      assert.deepEqual(records(site).approvals, []);
    }
  });

  test('the first code release, and a storage reset, which keeps the last look', async () => {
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
      await finished(await core.code.prepare({ site: 'a' }));
      assert.deepEqual(records(site).approvals, []);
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

test('operations of another site that come while a yes waits for the site: it is not written', T, async () => {
  const arrivals = {
    'a sync': (db) => addCore(db, { id: 'co_other', site: 'other' }),
    'a publication': (db) => addIntent(db, { id: 'op_other', intent: intentOf({ site: 'other' }) }),
  };
  for (const [name, arrive] of Object.entries(arrivals)) {
    const { site } = await filledSite(root);
    const seen = await seenOf(site);
    const holder = new DatabaseSync(site.dbPath);
    let answer;
    await createStateLock(holder).run('publish', async () => {
      answer = apply(site, { seen, patienceMs: 20_000 });
      await sleep(600); // it has found the site busy, and tries again
      arrive(holder);
    });
    const { ended, approved } = await answer;
    holder.close();
    assert.deepEqual([ended, approved], ['blocked', null], name);
    assert.deepEqual(records(site), { approvals: [], runs: [] }, name);
  }
});

test('a yes is not written into a database with operations of another site', T, async () => {
  const fills = {
    'a sync': (db) => addCore(db, { id: 'co_other', site: 'other' }),
    'a publication': (db) => addIntent(db, { id: 'op_other', intent: intentOf({ site: 'other' }) }),
  };
  for (const [name, fill] of Object.entries(fills)) {
    const { site } = await filledSite(root, fill);
    const { ended, approved, blocked } = await apply(site);
    assert.deepEqual([ended, approved, blocked.first[0].reason], ['blocked', null, 'other-site'], name);
    assert.deepEqual([records(site), removedIds(site)], [{ approvals: [], runs: [] }, []], name);
  }
});
