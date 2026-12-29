// Which source snapshots stay and which go (src/sources/snapshot-gc.ts, snapshot-uses.ts), with real syncs, previews
// and publications of a site with a snapshot source, over an in-memory store. The clock moves 20 days per sync, so
// three more syncs leave neither "the last 3" nor "30 days" to hold anything older.
import assert from 'node:assert/strict';
import { chmod, link, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { siteTables } from '../../dist/collections/table-source.js';
import { editedPages } from '../../dist/core/pages/edited.js';
import { bindArticle, loadSnapshotView } from '../../dist/integration/binding.js';
import { readLiveSiteBlocks } from '../../dist/operations/site-content.js';
import { readSourceInputs } from '../../dist/operations/source-inputs.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { runSnapshotGc } from '../../dist/sources/snapshot-gc.js';
import { selectWithEvidence } from '../../dist/sources/selection-evidence.js';
import {
  readManifest,
  readSelection,
  resolveContentRoot,
  snapshotDir,
  sourceDir,
} from '../../dist/sources/snapshots.js';
import { cleanupAll, live, open, setup } from '../publish/helpers.js';
import {
  NO_PUBLISHED,
  installPlugins,
  makeFolder,
  makeSite,
  registryOf,
  removeDir,
  tempDir,
  writeFixturePages,
} from './helpers.js';

const TOKEN = 'gc-test-token';
const DAY = 24 * 60 * 60 * 1000;
const PAGES = ['a', 'b', 'c'];
const COMMITTED = ['committed', 'done'];
const INSERT =
  'INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)';

const dirs = [];
let registry;
before(async () => {
  const deployment = await tempDir('gc-named-plugins');
  dirs.push(deployment);
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await cleanupAll();
  await Promise.all(dirs.map(removeDir));
});

/** A site whose pages a, b and c come from the snapshot source `docs`, and home from a folder. */
async function siteWithDocs(t) {
  const dir = await tempDir('gc-named');
  dirs.push(dir);
  await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  const docs = { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], credentials: { token: 'DOCS_TOKEN' } };
  const sources = [
    { id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: './content' } },
    { ...docs, settings: { file: './docs/pages.json' } },
  ];
  const site = makeSite({ dir, sources, registry });
  await mkdir(site.stateDir, { recursive: true });
  const { ws, store, publisher } = await setup({ dbPath: site.dbPath });
  publisher.close();
  let clock = Date.parse('2026-01-01T10:00:00.000Z');
  let version = 0;
  const pageId = {};

  /** The cleanup after the sync is the engine's own. */
  async function syncNow(afterBindings) {
    const result = await syncSource(site, 'docs', {
      registry,
      publishedPages: NO_PUBLISHED,
      siteBlocks: () => readLiveSiteBlocks(store),
      env: { DOCS_TOKEN: TOKEN },
      minFreeBytes: 0,
      now: () => new Date(clock),
      ...(afterBindings ? { hooks: { afterBindings } } : {}),
    });
    assert.ok(result.accepted, `${result.code}: ${JSON.stringify(result.diagnostics)}`);
    for (const item of result.items) pageId[item.native_id.slice('doc:'.length)] = item.page_id;
    return result;
  }

  /** Every page changes, `days` after the last sync; returns the new snapshot. */
  async function sync(days = 20, afterBindings = null) {
    version += 1;
    clock += days * DAY;
    const items = PAGES.map((name) => ({
      nativeId: `doc:${name}`,
      path: `/docs/${name}`,
      title: `Doc ${name}`,
      body: `Page ${name}, version ${version}.`,
    }));
    await writeFixturePages(path.join(dir, 'docs'), { revision: `r${version}`, token: TOKEN, items });
    const result = await syncNow(afterBindings);
    assert.equal(result.status, 'selected');
    return result.snapshot;
  }

  async function withPublisher(work) {
    const inputs = await readSourceInputs(site);
    const root = await resolveContentRoot(site, { registry, persistIdentity: false, publishedPages: NO_PUBLISHED });
    const { sourceRoots, mapper } = root;
    const opened = await open(ws, store, {
      contentRoot: root.root,
      sourceRoots,
      mapper,
      dbPath: site.dbPath,
      now: () => new Date(clock),
    });
    try {
      const result = await work(opened, inputs);
      assert.ok(COMMITTED.includes(result.state), JSON.stringify(result));
      return result;
    } finally {
      opened.close();
      await root.dispose();
    }
  }
  const idsOf = (names) => names.map((name) => pageId[name]);
  const gc = (dryRun, later = 0) => runSnapshotGc(site, { dryRun, now: clock + later });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    site,
    store,
    sync,
    gc,
    idsOf,
    now: () => clock,
    /** An operation as the publisher records it; returns its ID. */
    record(kind, state, intent, at = clock) {
      const db = new DatabaseSync(site.dbPath);
      const id = `op_${kind}_${state}`;
      const time = new Date(at).toISOString();
      const text = typeof intent === 'string' ? intent : JSON.stringify(intent);
      db.prepare(INSERT).run(id, kind, state, text, time, time);
      db.close();
      return id;
    },
    sql(text) {
      const db = new DatabaseSync(site.dbPath);
      db.exec(text);
      db.close();
    },
    withPublisher,
    publish: (...names) => withPublisher((p, inputs) => p.publish({ pages: idsOf(names), inputs, requestedBy: 't' })),
    preview: (...names) =>
      withPublisher((p, inputs) =>
        p.preview({ pages: names.length ? idsOf(names) : undefined, inputs, requestedBy: 't' }),
      ),
    /** Three more syncs, so that neither "the last 3" nor "30 days" holds anything older. */
    async age() {
      for (let n = 0; n < 3; n += 1) await sync();
    },
    snapshots: async () => (await readdir(path.join(sourceDir(site, 'docs'), 'snapshots'))).sort(),
  };
}

/** Exactly these snapshots are left besides the last three. */
async function assertOnlyKept(context, expected, message) {
  const kept = await context.snapshots();
  for (const snapshot of expected) assert.ok(kept.includes(snapshot), `${message}: ${snapshot} is kept`);
  assert.equal(kept.length, 3 + expected.length, `${message}: nothing else is kept`);
}

const selectedOf = async (context) => (await readSelection(context.site, 'docs')).snapshot;

test('a live page is no reason to keep its old snapshot', async (t) => {
  const context = await siteWithDocs(t);
  const published = await context.sync();
  await context.publish('a', 'b', 'c');
  await context.sync();
  await context.publish('a');
  await context.age();
  await assertOnlyKept(context, [], 'b and c are live from a snapshot that is gone');
  assert.ok(!(await context.snapshots()).includes(published));
  const pages = Object.values((await live(context.store)).cr.entries).map((entry) => entry.page_id);
  assert.deepEqual(pages.sort(), context.idsOf(['a', 'b', 'c']).sort(), 'live is whole');
  await context.publish('b');
});

test('a paused source is cleaned by the same rule, and keeps its selected snapshot', async (t) => {
  const context = await siteWithDocs(t);
  context.site.snapshots = { keepDays: 'forever' };
  for (let n = 0; n < 5; n += 1) await context.sync();
  delete context.site.snapshots;
  context.site.sources.find((source) => source.id === 'docs').enabled = false;
  const report = await context.gc(false);
  assert.equal(report.removed.length, 2);
  assert.deepEqual(report.kept, { selected: 1, operations: 0, preview: 0, retired: 0, recent: 2, young: 0 });
  assert.ok((await context.snapshots()).includes(await selectedOf(context)));
});

test('the newest preview keeps what it was built from; older previews keep nothing', async (t) => {
  const context = await siteWithDocs(t);
  await context.sync();
  await context.publish('a', 'b', 'c');
  await context.sync();
  await context.preview();
  const waiting = await context.sync();
  await context.preview('a');
  await context.age();
  await assertOnlyKept(context, [waiting], 'a preview that waits longer than 30 days');
  const selections = { docs: await selectedOf(context) };
  const edited = await editedPages(context.site, { docs: { snapshot: waiting } }, selections);
  assert.equal(edited.known, true);
  assert.equal(edited.pages.size, PAGES.length);
});

test('a rollback goes to a release whose snapshots are gone', async (t) => {
  const context = await siteWithDocs(t);
  const first = await context.sync();
  const target = await context.publish('a', 'b', 'c');
  await context.sync();
  await context.publish('a', 'b', 'c');
  await context.age();
  assert.ok(!(await context.snapshots()).includes(first));
  await context.withPublisher((publisher) => publisher.rollback({ to: target.siteRelease, requestedBy: 't' }));
  assert.equal((await live(context.store)).sr.rollback_to, target.siteRelease);
  const selections = { docs: await selectedOf(context) };
  const edited = await editedPages(context.site, { docs: { snapshot: first } }, selections);
  assert.equal(edited.known, false, 'said as unknown, not a failure');
  await context.publish('b');
});

test('an unfinished operation keeps its snapshots and those of the releases it names', async (t) => {
  const context = await siteWithDocs(t);
  context.site.snapshots = { keepDays: 'forever' };
  const ofTarget = await context.sync();
  const old = await context.publish('a');
  const ofBase = await context.sync();
  const current = await context.publish('a');
  const ofPreview = await context.sync();
  const migration = await context.preview();
  const ofOwn = await context.sync();
  await context.preview(); // the one before is not the newest any more
  context.record('rollback_full', 'commit_unknown', {
    base: { site_release: current.siteRelease },
    rollback_to: old.siteRelease,
  });
  context.record('site_migration', 'commit_pending', { migration: { preview: migration.siteRelease } });
  delete context.site.snapshots;
  await context.age();
  await assertOnlyKept(
    context,
    [ofTarget, ofBase, ofPreview, ofOwn],
    'both outcomes of the rollback, and the migration',
  );
  assert.equal((await context.gc(true)).kept.operations, 3);

  context.sql("UPDATE operations SET state = 'failed' WHERE state IN ('commit_unknown', 'commit_pending')");
  context.sql("UPDATE operations SET updated_at = '2025-01-01T00:00:00.000Z'");
  await context.gc(false);
  await assertOnlyKept(context, [ofOwn], 'only the newest preview is left');

  context.record('content_publish', 'requested', { inputs: { docs: { snapshot: ofOwn } } });
  assert.equal((await context.gc(true)).kept.operations, 1, 'its own snapshots');
});

test('nothing is removed when an operation or a selection cannot be read', async (t) => {
  const context = await siteWithDocs(t);
  context.site.snapshots = { keepDays: 'forever' };
  for (let n = 0; n < 5; n += 1) await context.sync();
  context.site.snapshots = { keepDays: 7, keepLast: 1 };
  const all = await context.snapshots();
  const refused = async (message) => {
    await assert.rejects(context.gc(false), message);
    assert.deepEqual(await context.snapshots(), all);
  };

  context.record('content_publish', 'prepared', { base: { site_release: 'sr_of_another_database' } });
  await refused(
    /names release sr_of_another_database, which this state database does not know\. No snapshot was removed/,
  );
  context.sql('UPDATE operations SET intent = \'{"inputs":{"docs":[]}}\' WHERE state = \'prepared\'');
  await refused(/The snapshots of operation op_content_publish_prepared cannot be read/);
  context.sql('DROP INDEX operations_by_preview_mode_and_time');
  context.sql("UPDATE operations SET intent = '{\"inputs\":' WHERE state = 'prepared'");
  await refused(/The operations in the state database cannot be read \(malformed JSON\)\. No snapshot was removed/);
  context.sql("DELETE FROM operations WHERE state = 'prepared'");
  context.record('preview', 'done', { target: { generation: '9' }, inputs: {} });
  await refused(/The generation of preview op_preview_done cannot be read\. No snapshot was removed/);
  context.sql("DELETE FROM operations WHERE kind = 'preview'");

  const file = path.join(sourceDir(context.site, 'docs'), 'selected.json');
  const text = await readFile(file, 'utf8');
  await writeFile(file, '{}');
  await refused(/is not a source selection record/);
  await writeFile(file, text);
  assert.equal((await context.gc(false)).removed.length, 3, 'all but the selected one and the one just replaced');
});

test('three quick selections do not take a snapshot that was just opened', async (t) => {
  const context = await siteWithDocs(t);
  context.site.snapshots = { keepDays: 7, keepLast: 1 };
  const opened = await context.sync();
  await context.sync(100);
  const reading = await selectedOf(context);
  assert.ok((await context.snapshots()).includes(opened), 'it was selected until a moment ago');
  await context.sync(100);
  for (let n = 0; n < 3; n += 1) await context.sync(0.01);
  const kept = await context.snapshots();
  assert.ok(kept.includes(reading), 'selected 100 days ago, replaced minutes ago');
  assert.ok(!kept.includes(opened), 'replaced 100 days ago');
  await context.sync(8);
  assert.ok(!(await context.snapshots()).includes(reading), 'more than a week after it was replaced');
});

test('days, count and forever take effect at the next cleanup, and the report names them', async (t) => {
  const context = await siteWithDocs(t);
  context.site.snapshots = { keepDays: 'forever', keepLast: 1 };
  for (let n = 0; n < 6; n += 1) await context.sync();
  const forever = await context.gc(false);
  assert.equal(forever.removed.length, 0);
  assert.deepEqual(forever.kept, { selected: 1, operations: 0, preview: 0, retired: 0, recent: 0, young: 5 });
  assert.deepEqual(forever.retention, {
    keepDays: { value: 'forever', from: 'site' },
    keepLast: { value: 1, from: 'site' },
  });

  // The five before the selected one were replaced 0, 20, 40, 60 and 80 days ago.
  context.site.snapshots = { keepDays: 50, keepLast: 1 };
  assert.equal((await context.gc(true)).removed.length, 2);
  context.site.snapshots = { keepLast: 5 };
  const five = await context.gc(true);
  assert.equal(five.removed.length, 1);
  assert.deepEqual(five.retention.keepDays, { value: 30, from: 'default' });
  delete context.site.snapshots;
  assert.equal((await context.gc(false)).removed.length, 3, 'the last 3 of the default, more than its 30 days');
  assert.equal((await context.snapshots()).length, 3);
});

test('an operation counts as a use; a snapshot never selected pushes out no used one', async (t) => {
  const context = await siteWithDocs(t);
  context.site.snapshots = { keepDays: 'forever' };
  const oldest = await context.sync();
  for (let n = 0; n < 4; n += 1) await context.sync();
  context.site.snapshots = { keepDays: 10, keepLast: 1 };
  context.record('content_publish', 'done', { inputs: { docs: { snapshot: oldest } } }, context.now() - 5 * DAY);
  assert.ok(!(await context.gc(true)).removed.some(({ snapshot }) => snapshot === oldest), 'named 5 days ago');
  context.sql("UPDATE operations SET updated_at = '2025-01-01T00:00:00.000Z'");
  assert.ok(
    (await context.gc(true)).removed.some(({ snapshot }) => snapshot === oldest),
    'named long ago',
  );

  // A selection that stopped halfway: its row stays `selecting` under the next selection.
  const never = `ss_${'2'.repeat(32)}`;
  const selected = await selectedOf(context);
  const manifest = await readManifest(context.site, 'docs', selected);
  await mkdir(snapshotDir(context.site, 'docs', never), { recursive: true });
  const text = JSON.stringify({ ...manifest, created_at: new Date(context.now()).toISOString() });
  await writeFile(path.join(snapshotDir(context.site, 'docs', never), 'manifest.json'), text);
  const db = new DatabaseSync(context.site.dbPath);
  const request = { snapshot: never, configDigest: 'other', sequence: 90, currentConfigDigest: null };
  const outcome = await selectWithEvidence(db, context.site, 'docs', request);
  db.close();
  assert.equal(outcome.selected, false);
  context.site.snapshots = { keepDays: 7, keepLast: 2 };
  const report = await context.gc(true);
  assert.equal(report.kept.recent, 1, 'the one used before the selected one');
  assert.equal(report.kept.young, 1, 'the new one, by its age alone');
});

test('a snapshot that is gone, one that is damaged and a disk error are told apart', async (t) => {
  const context = await siteWithDocs(t);
  const old = await context.sync();
  await context.age();
  const gone = { code: 'SOURCE_SNAPSHOT_GONE', message: /old snapshots are removed after a time\. Sync the source/ };
  await assert.rejects(readManifest(context.site, 'docs', old), gone);

  const selected = snapshotDir(context.site, 'docs', await selectedOf(context));
  const openRoot = () =>
    resolveContentRoot(context.site, { registry, persistIdentity: false, publishedPages: NO_PUBLISHED });
  if (process.getuid?.() !== 0) {
    await chmod(path.join(selected, 'manifest.json'), 0);
    await assert.rejects(openRoot(), { code: 'EACCES' });
  }
  await rm(path.join(selected, 'manifest.json'), { force: true });
  await assert.rejects(openRoot(), { code: 'SOURCE_SNAPSHOT_DAMAGED', message: /its manifest is missing/ });
  await rm(selected, { recursive: true });
  await assert.rejects(openRoot(), { code: 'SOURCE_SNAPSHOT_GONE' });
});

test('the editor integration and the reader of tables say that a snapshot is gone', async (t) => {
  const context = await siteWithDocs(t);
  const old = await context.sync();
  const view = await loadSnapshotView(context.site, 'docs', old);
  await context.age();
  const [item] = view.manifest.items;
  const proof = { uuid: 'x', langcode: 'en', inputs: { node: { vid: 1, alias: item.path } } };
  view.manifest.items = [{ ...item, native_id: 'x:en', revision: 'n1.1' }];
  await assert.rejects(loadSnapshotView(context.site, 'docs', old), { code: 'SOURCE_SNAPSHOT_GONE' });
  await assert.rejects(bindArticle(view, proof), { code: 'SOURCE_SNAPSHOT_GONE' });

  const from = { source: 'docs', path: 'data/events.csv', tab: null };
  const tables = siteTables(context.site, { docs: { snapshot: old } });
  await assert.rejects(tables.read({ from }, {}), { code: 'SOURCE_SNAPSHOT_GONE', message: /Sync the source again/ });
});

test('by generation and sequence, not by the clock: a clock that went back keeps the newest', async (t) => {
  const context = await siteWithDocs(t);
  context.site.snapshots = { keepDays: 'forever' };
  await context.sync();
  await context.publish('a', 'b', 'c');
  await context.sync();
  await context.preview();
  const newest = await context.sync(-30);
  await context.preview();
  const last = [await context.sync(-1), await context.sync(-1)];
  await context.sync(-1);
  context.site.snapshots = { keepDays: 7, keepLast: 3 };
  const report = await context.gc(true, 100 * DAY);
  const gone = report.removed.map(({ snapshot }) => snapshot);
  assert.deepEqual([report.kept.selected, report.kept.preview, report.kept.recent], [1, 1, 2]);
  for (const snapshot of [newest, ...last]) assert.ok(!gone.includes(snapshot));
});

test('a restored state database that does not know the current selection removes nothing of the source', async (t) => {
  const context = await siteWithDocs(t);
  context.site.snapshots = { keepDays: 'forever' };
  for (let n = 0; n < 5; n += 1) await context.sync();
  context.site.snapshots = { keepDays: 7, keepLast: 1 };
  const { sequence } = await readSelection(context.site, 'docs');
  context.sql(`DELETE FROM source_selections WHERE sequence >= ${sequence - 1}`);
  const report = await context.gc(false);
  assert.deepEqual([report.removed, report.skipped], [[], ['docs']]);
  assert.equal((await context.snapshots()).length, 5);
  await rm(path.join(sourceDir(context.site, 'docs'), 'selected.json'));
  assert.deepEqual((await context.gc(false)).skipped, ['docs'], 'the file is lost, the database had one');
});

for (const { name, setting, before } of [
  { name: 'keepDays 7, keepLast 1', setting: { keepDays: 7, keepLast: 1 }, before: 0 },
  { name: 'the defaults and a longer history', setting: undefined, before: 5 },
]) {
  test(`restored from a backup made during a sync, the next sync keeps what was replaced: ${name}`, async (t) => {
    const context = await siteWithDocs(t);
    context.site.snapshots = { keepDays: 'forever' };
    for (let n = 0; n < before; n += 1) await context.sync();
    const replaced = await context.sync();
    const { sequence } = await readSelection(context.site, 'docs');
    await context.sync(40);
    // The backup: made before the last sync selected, so the row of the one before was not confirmed yet.
    context.sql(`DELETE FROM source_selections WHERE sequence > ${sequence}`);
    context.sql(`UPDATE source_selections SET state = 'selecting' WHERE sequence = ${sequence}`);
    context.site.snapshots = setting;
    assert.deepEqual((await context.gc(false)).skipped, ['docs']);

    await context.sync(0.01);
    assert.ok((await context.snapshots()).includes(replaced), 'made 40 days ago, replaced minutes ago');
    await context.sync(31);
    assert.ok(!(await context.snapshots()).includes(replaced), 'replaced longer ago than keepDays');
  });
}

test('a sync cleans by the setting of now, not of its start; one it cannot read removes nothing', async (t) => {
  const context = await siteWithDocs(t);
  const { site } = context;
  const configFile = path.join(path.dirname(site.stateDir), 'foliwake.config.json');
  const configure = (snapshots) =>
    writeFile(
      configFile,
      JSON.stringify({
        version: 1,
        sites: [
          {
            id: site.id,
            code: { root: '.' },
            sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
            storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-test' },
            stateDir: './state',
            liveHosts: ['a.localhost'],
            previewBaseHost: 'preview.a.localhost',
            snapshots,
          },
        ],
      }),
    );
  await configure({ keepDays: 7, keepLast: 1 });
  Object.assign(site, { configFile, snapshots: { keepDays: 7, keepLast: 1 } });
  for (let n = 0; n < 3; n += 1) await context.sync();
  assert.equal((await context.snapshots()).length, 2, 'the selected one and the one just replaced');

  await context.sync(20, () => configure({ keepDays: 'forever' }));
  assert.equal((await context.snapshots()).length, 3);
  await context.sync(20, () => writeFile(configFile, '{'));
  assert.equal((await context.snapshots()).length, 4, 'the sync stands, nothing was removed');
  await configure({ keepDays: 7, keepLast: 1 });
  await context.sync();
  assert.equal((await context.snapshots()).length, 2);
});

test('the dry run equals the real run, bytes too; a stopped cleanup is finished by the next', async (t) => {
  const context = await siteWithDocs(t);
  await context.age();
  const folder = path.join(sourceDir(context.site, 'docs'), 'snapshots');
  const [old, half, pinned] = ['0', '1', '3'].map((digit) => `ss_${digit.repeat(32)}`);
  for (const name of [old, half, pinned]) {
    await mkdir(path.join(folder, name, 'files'), { recursive: true });
    await writeFile(path.join(folder, name, 'files', 'page.md'), 'x'.repeat(5000));
  }
  const manifest = await readManifest(context.site, 'docs', await selectedOf(context));
  const text = JSON.stringify({ ...manifest, created_at: '2025-01-01T00:00:00.000Z' });
  for (const name of [old, pinned]) await writeFile(path.join(folder, name, 'manifest.json'), text);
  await rename(path.join(folder, half), path.join(folder, `removing-${half}`));
  // A running operation holds a link of its own to a file of the third.
  await link(path.join(folder, pinned, 'files', 'page.md'), path.join(context.site.stateDir, 'pinned.md'));

  const dry = await context.gc(true);
  assert.deepEqual(dry.removed.map(({ snapshot }) => snapshot).sort(), [old, pinned]);
  assert.equal(dry.bytes.removed, 10000 + 2 * Buffer.byteLength(text), 'the pinned file frees nothing');
  assert.ok(dry.bytes.selected > 0 && dry.bytes.recent > 0);
  assert.equal(dry.bytes.preview + dry.bytes.operations + dry.bytes.young, 0);
  assert.ok((await context.snapshots()).includes(old), 'a dry run removes nothing');

  const applied = await context.gc(false);
  assert.deepEqual(applied, { ...dry, dryRun: false });
  await assertOnlyKept(context, [], 'the leftover is gone too');
  const again = await context.gc(false);
  assert.deepEqual([again.removed, again.bytes.removed], [[], 0]);
  assert.deepEqual(again.kept, applied.kept);
});
