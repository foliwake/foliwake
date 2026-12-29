// What a removal of a source may not leave open: a way around the page ledger, a page of the source fed again, files
// that go before a real new preview, traces of a plan, and the editor integration (src/operations/source-removal/).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';

import { integrationDbPath } from '../../dist/integration/engine.js';
import { openIntegrationStore } from '../../dist/integration/store.js';
import { contentFolderRoot } from '../../dist/operations/site-content.js';
import { finishRemoval } from '../../dist/operations/source-removal/removal.js';
import { openStore } from '../../dist/store/index.js';
import { pageText } from './helpers.js';
import {
  failureOf,
  jobOf,
  mark,
  movedSite,
  removalSite,
  removeWhole,
  succeeded,
  useFixturePlugins,
} from './source-removal-site.js';

const checkedOf = (site) => site.sql('SELECT checked_preview FROM retired_sources').map((row) => row.checked_preview);

describe('the page ledger', () => {
  useFixturePlugins();

  test('a folder in place of the sources is refused where others were, also with one folder left', async (t) => {
    const site = await movedSite(t, { sources: ['git', 'drive'], old: ['drive'], folder: true });
    await mark(site, 'drive');
    const raw = await site.readSettings();
    raw.sites[0].sources = raw.sites[0].sources.filter((source) => source.id === 'content');
    await site.writeSettings(raw);
    const config = await site.settings();
    assert.equal(config.sources.length, 1);
    await assert.rejects(contentFolderRoot(config, site.root), { code: 'SOURCE_CONTENT_OVERRIDE_REFUSED' });
  });

  test('a page of the source that a rollback brought back is not fed by another item', async (t) => {
    const site = await movedSite(t);
    await removeWhole(site, 'drive');
    const expect = { live: await site.liveNow() };
    await site.done((c) => c.channels.rollback({ site: 'a', to: site.wholeRelease, expect }), 'rollback');
    const before = site.ledger();
    const replace = (confirm) =>
      site.core((c) => c.sources.replacePage({ site: 'a', path: '/drive/d1', with: 'doc:d2', confirm }));
    for (const confirm of [false, true]) assert.equal((await failureOf(replace(confirm))).code, 'SOURCE_RETIRED');
    assert.deepEqual(site.ledger(), before);
  });

  test('a plan and a refused removal leave nothing in the state of a site with one folder', async (t) => {
    const site = await removalSite(t, { sources: [], folder: true });
    await site.prepare();
    const contents = () => {
      const tables = site.sql("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((r) => r.name);
      return tables.map((name) => [name, site.sql(`SELECT * FROM "${name}"`)]);
    };
    const before = contents();
    assert.ok(!before.some(([name]) => name === 'source_meta'));
    const plan = await site.plan('content');
    assert.equal(plan.next, 'blocked');
    assert.equal((await failureOf(site.remove('content', plan.expect))).code, 'SOURCE_WORKING_FOLDER');
    assert.deepEqual(contents(), before);
  });

  test('a plan of a removal that could go on writes nothing either', async (t) => {
    const site = await movedSite(t);
    const rows = () => [site.ledger(), site.sql('SELECT * FROM source_meta'), site.sql('SELECT * FROM ledger_heads')];
    const before = rows();
    assert.equal((await site.plan('drive')).next, 'remove');
    assert.deepEqual(rows(), before);
  });
});

test('a plan of a site whose storage folder is empty makes no store in it', async (t) => {
  const site = await removalSite(t, { sources: ['git'] });
  const bucket = path.join(site.root, 'storage', 'site-a');
  await mkdir(bucket, { recursive: true, mode: 0o700 }); // as the engine makes it
  const plan = await site.plan('git');
  assert.equal(plan.next, 'blocked');
  assert.equal((await failureOf(site.remove('git', plan.expect))).code, plan.refusals[0].code);
  assert.deepEqual(await readdir(bucket), []);
});

describe('the comparison with the new preview', () => {
  useFixturePlugins();

  test('no preview is not a success', async (t) => {
    const site = await movedSite(t);
    await mark(site, 'drive');
    const store = openStore((await site.settings()).store);
    const withoutPreview = {
      ...store,
      get: (key) => (key === 'refs/preview.json' ? Promise.resolve({ status: 'missing' }) : store.get(key)),
    };
    await finishRemoval(await jobOf(site, 'drive', { store: withoutPreview }), { retired: null });
    assert.deepEqual(checkedOf(site), [null]);
  });

  test('a preview from before the removal is not taken, also when the source never had a page', async (t) => {
    const site = await removalSite(t);
    await site.prepare();
    await site.sync('git');
    for (const source of ['drive', 'docs']) await site.disable(source);
    await succeeded(site.startPreview(), 'a preview that holds what it will hold after the removal');
    const answer = await site.remove('drive', (await site.plan('drive')).expect);
    assert.deepEqual([answer.next, answer.preview.checked], ['preview', false]);
    assert.match(answer.preview.problem, /was made before the removal/);
    assert.deepEqual(checkedOf(site), [null]);
    await succeeded(site.startPreview(), 'preview');
    assert.equal((await site.remove('drive', (await site.plan('drive')).expect)).preview.checked, true);
  });

  test('a preview of selected pages is not taken: it may miss a page of a local folder', async (t) => {
    const site = await movedSite(t, { folder: true, old: ['drive'], sources: ['git', 'drive'] });
    await site.remove('drive', (await site.plan('drive')).expect);
    const added = pageText({ id: 'added', pagePath: '/broken' });
    await writeFile(path.join(site.root, 'a-content', 'added.md'), added);
    await succeeded(site.startPreview([site.idsOf('git')[0]]), 'a preview of one page');
    const answer = await site.remove('drive', (await site.plan('drive')).expect);
    assert.deepEqual([answer.next, answer.preview.checked], ['preview', false]);
    assert.match(answer.preview.problem, /not made as one of every page/);
    assert.ok(!(await site.pages('preview'))['/broken'], 'the page that is missing');
    await succeeded(site.startPreview(), 'a full preview');
    assert.equal((await site.remove('drive', (await site.plan('drive')).expect)).preview.checked, true);
  });

  test('a plan and the comparison leave the old pin of a running process alone', async (t) => {
    const site = await movedSite(t);
    await site.remove('drive', (await site.plan('drive')).expect);
    await succeeded(site.startPreview(), 'preview');
    const pin = path.join(site.stateDir, 'tmp', 'combined-of-dev');
    await mkdir(pin, { recursive: true });
    const longAgo = new Date(Date.now() - 3 * 24 * 3_600_000);
    await utimes(pin, longAgo, longAgo);
    const { expect, preview } = await site.plan('drive');
    assert.equal(preview.problem, null, 'it was compared');
    assert.equal((await site.remove('drive', expect)).preview.checked, true);
    assert.ok((await stat(pin)).isDirectory());
  });

  test('a rollback after the preview: its live pages are missing there, so another preview is asked for', async (t) => {
    const site = await movedSite(t);
    await site.remove('drive', (await site.plan('drive')).expect);
    await succeeded(site.startPreview(), 'preview');
    const expect = { live: await site.liveNow() };
    await site.done((c) => c.channels.rollback({ site: 'a', to: site.wholeRelease, expect }), 'rollback');
    const answer = await site.remove('drive', (await site.plan('drive')).expect);
    assert.deepEqual([answer.next, answer.preview.checked], ['preview', false]);
    assert.match(answer.preview.problem, /does not hold 3 page\(s\) it should/);
    assert.deepEqual(checkedOf(site), [null]);
    await succeeded(site.startPreview(), 'preview');
    assert.equal((await site.remove('drive', (await site.plan('drive')).expect)).next, 'wait');
  });

  test('it is made while the state lease is held', async (t) => {
    const site = await movedSite(t);
    await site.remove('drive', (await site.plan('drive')).expect);
    await succeeded(site.startPreview(), 'preview');
    const store = openStore((await site.settings()).store);
    const holders = [];
    const watched = {
      ...store,
      get(key) {
        holders.push(site.sql('SELECT command FROM state_lock').map((row) => row.command)[0]);
        return store.get(key);
      },
    };
    await finishRemoval(await jobOf(site, 'drive', { store: watched }), { retired: null });
    assert.ok(holders.length > 0 && holders.every((command) => command === 'finish the removal of drive'));
    assert.deepEqual(checkedOf(site), [await site.previewNow()]);
  });
});

describe('the cleanup of an old, compared removal', () => {
  useFixturePlugins();

  /** As if everything of it were over: marked long ago, its preview compared. */
  async function agedSite(t) {
    const site = await movedSite(t);
    await mark(site, 'drive');
    site.age('drive');
    site.sql("UPDATE retired_sources SET checked_preview = 'sr_x'");
    return site;
  }

  test('the newest preview still holds its snapshot', async (t) => {
    const site = await agedSite(t);
    assert.equal((await site.gc()).kept.preview > 0, true);
    assert.ok(await site.hasFolder('drive'));
    await succeeded(site.startPreview(), 'a preview without it');
    await site.gc();
    assert.equal(await site.hasFolder('drive'), false);
  });

  test('an operation that has not finished still holds its snapshot', async (t) => {
    const site = await agedSite(t);
    const snapshot = site.sql("SELECT snapshot FROM source_selections WHERE source = 'drive'")[0].snapshot;
    await succeeded(site.startPreview(), 'a preview without it');
    const intent = JSON.stringify({ inputs: { drive: { snapshot } } });
    site.sql(
      'INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at) ' +
        "VALUES ('op_open', 'content_publish', 'prepared', ?, 't', 't')",
      intent,
    );
    assert.equal((await site.gc()).kept.operations, 1);
    assert.ok(await site.hasFolder('drive'));
    site.sql("UPDATE operations SET state = 'failed' WHERE operation_id = 'op_open'");
    await site.gc();
    assert.equal(await site.hasFolder('drive'), false);
  });
});

describe('the editor integration', () => {
  useFixturePlugins();

  test('a command that is not at its end refuses the removal, whatever its age', async (t) => {
    const site = await movedSite(t);
    const file = integrationDbPath(await site.settings());
    openIntegrationStore(file).close();
    const db = new DatabaseSync(file);
    t.after(() => db.close());
    const long = '2020-01-01T00:00:00.000Z';
    db.prepare(
      'INSERT INTO commands (command_id, connection, kind, idempotency_key, request_hash, actor, pages, state, ' +
        'intent_id, created_at, updated_at) ' +
        "VALUES ('c', 'shop', 'update-preview', 'k', 'h', '{}', '[]', '', 'op', ?, ?)",
    ).run(long, long);
    const refusals = async (state) => {
      db.prepare('UPDATE commands SET state = ?').run(state);
      return (await site.plan('drive')).refusals;
    };
    for (const state of ['accepted', 'preparing-preview', 'reconciling', 'a-state-of-later']) {
      const [refusal] = await refusals(state);
      assert.equal(refusal.code, 'SOURCE_REMOVE_COMMANDS');
      assert.match(refusal.message, /\(update-preview\)\. Start it with the connections they came from/);
    }
    for (const state of ['preview-ready', 'succeeded', 'failed']) assert.deepEqual(await refusals(state), []);
  });
});
