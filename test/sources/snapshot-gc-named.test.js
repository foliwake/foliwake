// Which snapshots the live release, the current preview and running operations keep (src/sources/named-snapshots.ts),
// with real syncs, previews and publications of a site with a snapshot source, over an in-memory store. The clock
// moves 10 days per sync and each scenario syncs until "the last 3" and "7 days" hold no old snapshot any more.
import assert from 'node:assert/strict';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { editedPages } from '../../dist/core/pages/edited.js';
import { readLiveSiteBlocks } from '../../dist/operations/site-content.js';
import { readSourceInputs } from '../../dist/operations/source-inputs.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { namedSnapshots } from '../../dist/sources/named-snapshots.js';
import { runSnapshotGc } from '../../dist/sources/snapshot-gc.js';
import { readManifest, resolveContentRoot, sourceDir } from '../../dist/sources/snapshots.js';
import { openDatabase } from '../../dist/publish/db.js';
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

  /** Every page changes; returns the new snapshot. The cleanup after the sync is the engine's own. */
  async function sync() {
    version += 1;
    clock += 10 * DAY;
    const items = PAGES.map((name) => ({
      nativeId: `doc:${name}`,
      path: `/docs/${name}`,
      title: `Doc ${name}`,
      body: `Page ${name}, version ${version}.`,
    }));
    await writeFixturePages(path.join(dir, 'docs'), { revision: `r${version}`, token: TOKEN, items });
    const result = await syncSource(site, 'docs', {
      registry,
      publishedPages: NO_PUBLISHED,
      siteBlocks: () => readLiveSiteBlocks(store),
      env: { DOCS_TOKEN: TOKEN },
      minFreeBytes: 0,
      now: () => new Date(clock),
    });
    assert.equal(result.status, 'selected', `${result.code}: ${JSON.stringify(result.diagnostics)}`);
    for (const item of result.items) pageId[item.native_id.slice('doc:'.length)] = item.page_id;
    return result.snapshot;
  }

  async function withPublisher(work) {
    const inputs = await readSourceInputs(site);
    const root = await resolveContentRoot(site, { registry, persistIdentity: false, publishedPages: NO_PUBLISHED });
    const { sourceRoots, mapper } = root;
    const opened = await open(ws, store, { contentRoot: root.root, sourceRoots, mapper, dbPath: site.dbPath });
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
  const gc = (dryRun) => runSnapshotGc(site, { dryRun, now: clock });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    site,
    store,
    sync,
    gc,
    idsOf,
    withPublisher,
    publish: (...names) => withPublisher((p, inputs) => p.publish({ pages: idsOf(names), inputs, requestedBy: 't' })),
    preview: (...names) =>
      withPublisher((p, inputs) =>
        p.preview({ pages: names.length ? idsOf(names) : undefined, inputs, requestedBy: 't' }),
      ),
    /** Three more syncs, so that neither "the last 3" nor "7 days" holds anything older. */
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

test('live pages keep the snapshots they came from, however old; superseded publications keep nothing', async (t) => {
  const context = await siteWithDocs(t);
  const superseded = await context.sync();
  await context.publish('a', 'b', 'c');
  const ofB = await context.sync();
  await context.publish('b', 'c');
  const ofA = await context.sync();
  await context.publish('a');
  const ofC = await context.sync();
  await context.publish('c');
  await context.age();
  await assertOnlyKept(context, [ofA, ofB, ofC], 'three live pages from three snapshots');
  assert.ok(!(await context.snapshots()).includes(superseded), 'every page of the first publication was replaced');

  await context.withPublisher((publisher) => publisher.unpublish({ pages: context.idsOf(['b']), requestedBy: 't' }));
  await context.gc(false);
  await assertOnlyKept(context, [ofA, ofC], 'page b is not live any more');
});

test('a disabled source whose pages are live keeps what they came from, and its selected snapshot', async (t) => {
  const context = await siteWithDocs(t);
  const published = await context.sync();
  await context.publish('a');
  await context.age();
  const selected = (await readSourceInputs(context.site)).docs.snapshot;
  context.site.sources.find((source) => source.id === 'docs').enabled = false;
  const report = await context.gc(false);
  assert.deepEqual({ ...report.kept }, { selected: 1, live: 1, preview: 0, operations: 0, recent: 2, young: 0 });
  const kept = await context.snapshots();
  assert.ok(kept.includes(published) && kept.includes(selected));
});

test('the current preview keeps its snapshots, also of the pages it only kept; older previews keep nothing', async (t) => {
  const context = await siteWithDocs(t);
  await context.sync();
  await context.publish('a', 'b', 'c');
  const live1 = (await context.snapshots())[0];
  const old = await context.sync();
  await context.preview();
  const ofKept = await context.sync();
  await context.preview();
  const ofA = await context.sync();
  await context.preview('a'); // b and c stay as the preview before had them
  await context.age();
  await assertOnlyKept(context, [live1, ofKept, ofA], 'live, the kept pages, the page prepared last');
  assert.ok(!(await context.snapshots()).includes(old), 'the first preview was replaced as a whole');

  const inputs = { docs: { snapshot: ofA } };
  const selections = { docs: (await readSourceInputs(context.site)).docs.snapshot };
  const edited = await editedPages(context.site, inputs, selections);
  assert.equal(edited.known, true, 'the pages changed since the preview can be told');
  assert.equal(edited.pages.size, PAGES.length);
});

test('a rollback: live goes back although snapshots are gone, and what live names again is kept from then on', async (t) => {
  const context = await siteWithDocs(t);
  const first = await context.sync();
  const target = await context.publish('a', 'b', 'c');
  const second = await context.sync();
  await context.publish('a', 'b', 'c');
  await context.withPublisher((publisher) => publisher.rollback({ to: target.siteRelease, requestedBy: 't' }));
  await context.age();
  await assertOnlyKept(context, [first], 'live has the pages of the first publication again');

  const third = await context.publish('a', 'b', 'c');
  await context.age();
  assert.ok(!(await context.snapshots()).includes(first), 'nothing live came from it any more');
  await context.withPublisher((publisher) => publisher.rollback({ to: target.siteRelease, requestedBy: 't' }));
  assert.equal((await live(context.store)).sr.rollback_to, target.siteRelease, 'a rollback reads no snapshot');
  assert.notEqual(third.siteRelease, target.siteRelease);
  await context.gc(false);
  await context.sync();
  await context.publish('b');

  const gone = () => readManifest(context.site, 'docs', second);
  await assert.rejects(gone, {
    code: 'SOURCE_SNAPSHOT_GONE',
    message: /Sync the source again, then update the preview/,
  });
  const selections = { docs: (await readSourceInputs(context.site)).docs.snapshot };
  const edited = await editedPages(context.site, { docs: { snapshot: second } }, selections);
  assert.equal(edited.known, false, 'said as unknown, not a failure');
});

test('a migration keeps the snapshots of its reviewed preview', async (t) => {
  const context = await siteWithDocs(t);
  const before = await context.sync();
  await context.publish('a', 'b', 'c');
  const migrated = await context.sync();
  const { code_release: codeRelease } = (await live(context.store)).sr;
  const prepared = await context.withPublisher((p, inputs) =>
    p.prepareMigration({ codeRelease, inputs, requestedBy: 't' }),
  );
  await context.withPublisher((p) => p.commitMigration({ preview: prepared.siteRelease, requestedBy: 't' }));
  await context.sync();
  await context.preview(); // the migration's preview is not the current one any more
  const current = (await readSourceInputs(context.site)).docs.snapshot;
  await context.age();
  await assertOnlyKept(context, [migrated, current], 'every live page came with the migration');
  assert.ok(!(await context.snapshots()).includes(before));
});

test('an operation that has not finished keeps its snapshot; once it ended it does not', async (t) => {
  const context = await siteWithDocs(t);
  const named = await context.sync();
  const db = new DatabaseSync(context.site.dbPath);
  t.after(() => db.close());
  const insert =
    'INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at) VALUES (?,?,?,?,?,?)';
  const intent = JSON.stringify({ inputs: { docs: { snapshot: named } } });
  db.prepare(insert).run('op_running', 'content_publish', 'commit_unknown', intent, 'x', 'x');
  await context.age();
  assert.equal((await context.gc(true)).kept.operations, 1);
  await assertOnlyKept(context, [named], 'its outcome is not known yet');
  db.prepare("UPDATE operations SET state = 'failed' WHERE operation_id = 'op_running'").run();
  await context.gc(false);
  await assertOnlyKept(context, [], 'a failed operation of the past');
});

test('an operation that cannot be read removes nothing', async (t) => {
  const context = await siteWithDocs(t);
  await context.sync();
  const db = new DatabaseSync(context.site.dbPath);
  t.after(() => db.close());
  db.exec('DROP INDEX operations_by_preview_mode_and_time');
  const insert =
    'INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at) VALUES (?,?,?,?,?,?)';
  db.prepare(insert).run('op_broken', 'content_publish', 'requested', '{"inputs":', 'x', 'x');
  await context.age();
  assert.equal((await context.snapshots()).length, 4, 'the syncs stand, their cleanup did not run');
  await assert.rejects(context.gc(false), /malformed JSON/);
  assert.equal((await context.snapshots()).length, 4);
});

test('the dry run says the bytes per reason, equal to the real run; a stopped cleanup is finished by the next', async (t) => {
  const context = await siteWithDocs(t);
  await context.sync();
  await context.publish('a');
  const [published] = await context.snapshots();
  await context.age();
  // An old snapshot as a site has it from before this rule, and one whose removal stopped halfway.
  const folder = path.join(sourceDir(context.site, 'docs'), 'snapshots');
  const old = `ss_${'0'.repeat(32)}`;
  const half = `ss_${'1'.repeat(32)}`;
  for (const name of [old, half]) {
    await mkdir(path.join(folder, name, 'files'), { recursive: true });
    await writeFile(path.join(folder, name, 'files', 'page.md'), 'x'.repeat(5000));
  }
  const manifest = { ...(await readManifest(context.site, 'docs', published)), created_at: '2025-01-01T00:00:00.000Z' };
  await writeFile(path.join(folder, old, 'manifest.json'), JSON.stringify(manifest));
  await rename(path.join(folder, half), path.join(folder, `removing-${half}`));

  const dry = await context.gc(true);
  assert.deepEqual(dry.removed, [{ source: 'docs', snapshot: old }]);
  assert.ok(dry.bytes.removed > 10000 && dry.bytes.removed < 20000, `both folders count: ${dry.bytes.removed}`);
  assert.ok(dry.bytes.selected > 0 && dry.bytes.live > 0 && dry.bytes.recent > 0);
  assert.equal(dry.bytes.preview + dry.bytes.operations + dry.bytes.young, 0);
  assert.ok((await context.snapshots()).includes(old), 'a dry run removes nothing');

  const applied = await context.gc(false);
  assert.deepEqual(applied, { ...dry, dryRun: false });
  await assertOnlyKept(context, [published], 'the leftover is gone too');
  const again = await context.gc(false);
  assert.deepEqual(again.removed, []);
  assert.equal(again.bytes.removed, 0);
  assert.deepEqual(again.kept, applied.kept);
});

/** The live names of a database with these committed operations, oldest first. */
function liveNamesOf(t, operations) {
  const { raw } = openDatabase(':memory:');
  t.after(() => raw.close());
  const insert =
    "INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at) VALUES (?,?,'done',?,?,?)";
  operations.forEach(({ kind = 'content_publish', release, base = null, snapshot, ...rest }, index) => {
    const target = release ? { site_release: release, generation: index + 1 } : null;
    const inputs = snapshot ? { docs: { snapshot } } : undefined;
    const intent = { base: { site_release: base }, target, inputs, pages: [], init: false, ...rest };
    raw.prepare(insert).run(`op_${index}`, kind, JSON.stringify(intent), 'x', 'x');
  });
  return [...namedSnapshots(raw).live].sort();
}

const FIRST = { kind: 'code_release', release: 'sr1', init: true };
const OLD = { release: 'sr2', base: 'sr1', snapshot: 'ss_old', pages: ['a'] };
const NEW = { release: 'sr3', base: 'sr2', snapshot: 'ss_new', pages: ['a'] };

test('a chain without gaps names the newest publication of a page, through code releases too', (t) => {
  const code = { kind: 'code_release', release: 'sr4', base: 'sr3' };
  assert.deepEqual(liveNamesOf(t, [FIRST, OLD, NEW, code]), ['ss_new']);
});

test('behind a release this database does not know, every older live operation counts', (t) => {
  const afterGap = { release: 'sr9', base: 'sr8', snapshot: 'ss_after', pages: ['b'] };
  assert.deepEqual(liveNamesOf(t, [FIRST, OLD, NEW, afterGap]), ['ss_after', 'ss_new', 'ss_old']);
  const rollback = { kind: 'rollback_full', release: 'sr4', base: 'sr3', rollback_to: 'sr0' };
  assert.deepEqual(liveNamesOf(t, [FIRST, OLD, NEW, rollback]), ['ss_new', 'ss_old']);
  const recovered = { kind: 'recovery_purge', reconciled_through: 'sr7' };
  assert.deepEqual(liveNamesOf(t, [FIRST, OLD, NEW, recovered]), ['ss_new', 'ss_old']);
});

test('a page taken out of a reviewed preview is as live had it, so its older publication still counts', (t) => {
  const { raw } = openDatabase(':memory:');
  t.after(() => raw.close());
  const insert =
    "INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at) VALUES (?,?,'done',?,?,?)";
  const add = (id, kind, intent) => raw.prepare(insert).run(id, kind, JSON.stringify(intent), 'x', 'x');
  const target = (release, generation) => ({ target: { site_release: release, generation } });
  const inputs = (snapshot) => ({ inputs: { docs: { snapshot } } });
  add('op_1', 'code_release', { ...target('sr1', 1), init: true });
  add('op_2', 'content_publish', {
    ...target('sr2', 2),
    base: { site_release: 'sr1' },
    pages: ['a'],
    ...inputs('ss_a'),
  });
  const kept = [{ page_id: 'b', prepared_by: { operation: 'op_3', site_release: 'srp1' } }];
  add('op_3', 'preview', { ...target('srp1', 1), pages: ['a', 'b'], ...inputs('ss_b') });
  add('op_4', 'preview', { ...target('srp2', 2), pages: ['a'], unpreview: ['a'], retained: kept });
  const migration = { base: { site_release: 'sr2' }, migration: { preview: 'srp2' }, pages: ['a', 'b'] };
  add('op_5', 'site_migration', { ...target('sr3', 3), ...migration });
  assert.deepEqual([...namedSnapshots(raw).live].sort(), ['ss_a', 'ss_b']);
});
