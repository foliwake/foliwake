// What a removal of a source may not leave open: a way around the page ledger, a page of the source fed again, files
// that go before a real new preview, traces of a plan, and the editor integration (src/operations/source-removal/).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';

import { createSiteEngine, integrationDbPath } from '../../dist/integration/engine.js';
import { openIntegrationStore } from '../../dist/integration/store.js';
import { contentFolderRoot } from '../../dist/operations/site-content.js';
import { finishRemoval } from '../../dist/operations/source-removal/removal.js';
import { openStore } from '../../dist/store/index.js';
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

  test('a folder in place of the sources is refused on a site that had others, also with one folder left', async (t) => {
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

describe('the editor integration', () => {
  useFixturePlugins();

  const refusalsOf = async (site) => (await site.plan('drive')).refusals.map((refusal) => refusal.code);

  test('a connection that names the source refuses the removal', async (t) => {
    const site = await movedSite(t);
    const file = path.join(site.root, 'foliwake.connections.json');
    const connect = (...connections) => writeFile(file, JSON.stringify({ version: 1, connections }));
    await connect({ id: 'shop', site: 'a', sourceId: 'drive' }, { id: 'other', site: 'b', sourceId: 'drive' });
    const [refusal] = (await site.plan('drive')).refusals;
    assert.equal(refusal.code, 'SOURCE_REMOVE_CONNECTED');
    assert.match(refusal.message, /\(connections "shop"\)/);
    await connect({ id: 'shop', site: 'a', sourceId: 'git' });
    assert.deepEqual(await refusalsOf(site), []);
    await writeFile(file, '{');
    assert.match((await failureOf(site.plan('drive'))).message, /foliwake\.connections\.json is not valid JSON/);
  });

  test('its command that has not ended counts as unfinished work, for as long as it may still run', async (t) => {
    const site = await movedSite(t);
    const file = integrationDbPath(await site.settings());
    openIntegrationStore(file).close();
    const db = new DatabaseSync(file);
    t.after(() => db.close());
    const at = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
    db.prepare(
      'INSERT INTO commands (command_id, connection, kind, idempotency_key, request_hash, actor, pages, state, ' +
        "created_at, updated_at) VALUES ('c', 'shop', 'confirm-review', 'k', 'h', '{}', '[]', 'accepted', ?, ?)",
    ).run(at(0), at(0));
    assert.deepEqual(await refusalsOf(site), ['SOURCE_REMOVE_UNFINISHED']);
    db.prepare("UPDATE commands SET state = 'succeeded'").run();
    assert.deepEqual(await refusalsOf(site), []);
    db.prepare("UPDATE commands SET state = 'accepted', created_at = ?").run(at(25));
    assert.deepEqual(await refusalsOf(site), []);
  });

  test('one that was running before the removal reads nothing of the source any more', async (t) => {
    const site = await movedSite(t);
    const engine = await createSiteEngine(await site.settings());
    t.after(() => engine.close());
    const { snapshot } = await engine.selected('drive');
    await mark(site, 'drive');
    const isGone = { code: 'SOURCE_RETIRED' };
    await assert.rejects(engine.selected('drive'), isGone);
    await assert.rejects(engine.notReread('drive', snapshot), isGone);
    await assert.rejects(engine.snapshotView('drive', snapshot), isGone);
    assert.ok(await engine.selected('git'));
  });
});
