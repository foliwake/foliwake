// A real site for the removal of a source (source-removal*.test.js): its storage is a folder, its three sources are
// read by the fixture plugin. `git` is the one in use; `drive` and `docs` are the old ones: their pages were live,
// were taken off, and both are disabled. Everything goes through core, as from the command line.
import './helpers.js';
import assert from 'node:assert/strict';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { openSiteContentRoot, publishedPagesReader } from '../../dist/operations/site-content.js';
import { markRetired } from '../../dist/operations/source-removal/removal.js';
import { runSnapshotGc } from '../../dist/sources/snapshot-gc.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { openStore } from '../../dist/store/index.js';
import { git } from '../publish/helpers.js';
import { makeProject } from '../publish/sites-helpers.js';
import {
  COMMUNITY_PACKAGE,
  bytesOrNull,
  installPlugins,
  makeFolder,
  removeDir,
  tempDir,
  writeFixturePages,
} from './helpers.js';

const TOKEN = 'removal-test-token';
const SITE = 'a';
const DAY = 24 * 60 * 60 * 1000;
export const NAMES = { git: ['one', 'two', 'three'], drive: ['d1', 'd2', 'd3'], docs: ['x1', 'x2'] };

const itemsOf = (source, version = 1) =>
  NAMES[source].map((name) => ({
    nativeId: `doc:${name}`,
    path: `/${source}/${name}`,
    title: `Page ${name}`,
    body: `Page ${name}, version ${version}.`,
    ...(name === 'one' ? { image: { name: 'images/road.jpg', file: 'road.jpg', alt: 'A road' } } : {}),
  }));

const entryOf = (id) => ({
  id,
  plugin: 'fixture-pages',
  owns: [`/${id}`],
  settings: { file: `./upstream/${id}/pages.json` },
  credentials: { token: `REMOVAL_${id.toUpperCase()}_TOKEN` },
});

/**
 * The plugins of the tests of a `describe`; with `preservesLayout`, a single source keeps its files without a folder of
 * its own.
 */
export function useFixturePlugins({ preservesLayout = false } = {}) {
  let dir;
  before(async () => {
    dir = await installed(preservesLayout);
  });
  after(() => removeDir(dir));
}

async function installed(preservesLayout) {
  const dir = await tempDir('removal-plugins');
  const file = await installPlugins(dir);
  const plugin = path.join(dir, 'node_modules', ...COMMUNITY_PACKAGE.split('/'));
  if (preservesLayout) {
    for (const name of (await readdir(plugin)).filter((one) => one.endsWith('.js'))) {
      const text = await readFile(path.join(plugin, name), 'utf8');
      await writeFile(path.join(plugin, name), text.replace('preservesLayout: false', 'preservesLayout: true'));
    }
  }
  process.env.FOLIWAKE_PLUGINS = file;
  for (const id of Object.keys(NAMES)) process.env[`REMOVAL_${id.toUpperCase()}_TOKEN`] = TOKEN;
  return dir;
}

/** Core over the project's file, opened again for each call: as separate commands. */
async function withCore(file, work) {
  const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
  const logged = { ...runtime, logDetail: () => {} };
  try {
    return await work(createOperatorCaller(logged), logged);
  } finally {
    await closeCore(logged);
  }
}

const settled = (core, { site, id }) => core.operations.wait({ site, id, until: 'commit', timeoutMs: 120_000 });

export const failureOf = (promise) =>
  promise.then(
    () => assert.fail('expected a refusal'),
    (error) => error.coreError ?? error,
  );

export async function removalSite(t, { sources = Object.keys(NAMES), folder = false } = {}) {
  const project = await makeProject({ ids: [SITE], endpoint: 'file:///nowhere' });
  t.after(project.cleanup);
  const raw = JSON.parse(await readFile(project.file, 'utf8'));
  const [entry] = raw.sites;
  entry.storage = { endpoint: pathToFileURL(path.join(project.root, 'storage')).href, bucket: 'site-a' };
  const local = {
    id: 'content',
    plugin: 'local-markdown',
    owns: ['=/', '=/broken'],
    settings: { root: './a-content' },
  };
  entry.sources = [...(folder ? [local] : []), ...sources.map(entryOf)];
  const home = path.join(project.root, 'a-content');
  await rm(home, { recursive: true, force: true });
  if (folder) {
    await makeFolder(home, [{ file: 'index.md', id: 'home', pagePath: '/', title: 'Home' }]);
  }
  await writeFile(project.file, JSON.stringify(raw, null, 2));
  const upstream = (source, version) =>
    writeFixturePages(path.join(project.root, 'upstream', source), {
      revision: `r${version}`,
      token: TOKEN,
      items: itemsOf(source, version),
    });
  for (const source of sources) await upstream(source, 1);
  return siteTools({ ...project, upstream });
}

function siteTools({ file, root, upstream }) {
  const core = (work) => withCore(file, work);
  const run = (start) => core(async (caller) => settled(caller, await start(caller)));
  const done = async (start, what) => {
    const operation = await run(start);
    assert.equal(operation.state, 'succeeded', `${what}: ${JSON.stringify(operation.error)}`);
    return operation.result;
  };
  const settings = () => core((_caller, runtime) => runtime.siteSettings(SITE));
  const statusOf = () => core((caller) => caller.sites.status({ site: SITE }));
  const previewNow = async () => (await statusOf()).preview?.site_release ?? null;
  const liveNow = async () => (await statusOf()).live?.site_release ?? null;
  const stateDir = path.join(root, 'state', SITE);
  const dbPath = path.join(stateDir, 'publisher.sqlite');
  const tools = {
    root,
    file,
    stateDir,
    dbPath,
    upstream,
    core,
    run,
    done,
    settings,
    previewNow,
    liveNow,
    store: async () => openStore((await settings()).store),
    prepare: () => done((caller) => caller.code.prepare({ site: SITE }), 'prepare'),
    sync: (source) => done((caller) => caller.sources.sync({ site: SITE, target: { source } }), `sync ${source}`),
    /** A preview of `pages` (null: every page). */
    startPreview: async (pages = null) => {
      const expect = { preview: await previewNow() };
      return run((caller) => caller.channels.preview({ site: SITE, pages, expect }));
    },
    startPublish: async (pages) => {
      const expect = { preview: await previewNow() };
      return run((caller) => caller.channels.publish({ site: SITE, pages, expect }));
    },
    plan: (source) => core((caller) => caller.sources.removePlan({ site: SITE, source })),
    remove: (source, expect) => core((caller) => caller.sources.remove({ site: SITE, source, expect })),
    disable: (source) => core((caller) => caller.sources.disable({ site: SITE, source })),
    readSettings: async () => JSON.parse(await readFile(file, 'utf8')),
    writeSettings: (raw) => writeFile(file, JSON.stringify(raw, null, 2)),
    sql(query, ...values) {
      const db = new DatabaseSync(dbPath);
      try {
        return db.prepare(query).all(...values);
      } finally {
        db.close();
      }
    },
    async pages(channel) {
      const prefix = channel === 'preview' ? 'preview/' : '';
      const store = await tools.store();
      const read = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));
      const ref = await read(`refs/${channel}.json`);
      const release = await read(`${prefix}site-releases/${ref.site_release}.json`);
      return (await read(`${prefix}content-releases/${release.content_release}.json`)).entries;
    },
    /** Page IDs of a source, by the ledger. */
    idsOf: (source) =>
      tools.sql('SELECT page_id FROM page_ledger WHERE owner = ? ORDER BY page_id', source).map((row) => row.page_id),
    /** Every row of the ledger and of the bindings. */
    ledger: () => ({
      pages: tools.sql('SELECT page_id, owner, native_id, state FROM page_ledger ORDER BY page_id'),
      bindings: tools.sql('SELECT source, native_id, page_id FROM source_bindings ORDER BY page_id'),
    }),
    /** `foliwake source gc --apply`. */
    gc: async () => runSnapshotGc(await settings(), { dryRun: false }),
    folderOf: (source) => path.join(stateDir, 'sources', source),
    hasFolder: async (source) => (await readdir(path.join(stateDir, 'sources'))).includes(source),
    /** As if the source had been taken out `days` ago. */
    age(source, days = 8) {
      const at = new Date(Date.now() - days * DAY).toISOString();
      tools.sql('UPDATE retired_sources SET retired_at = ? WHERE source = ?', at, source);
    },
    objects: async () => {
      const keys = [];
      for await (const page of bucketAdmin((await settings()).store).list()) keys.push(...page.map(({ key }) => key));
      return keys.sort();
    },
    bytes: bytesOrNull,
  };
  return tools;
}

function commitAll(code) {
  git(code, 'add', '-A');
  git(code, 'commit', '-q', '--allow-empty', '-m', 'the code of the test');
}

/** Release 1, every source synced, previewed and live; then `old` taken off live, disabled, and in the preview again. */
export async function movedSite(t, options = {}) {
  const site = await removalSite(t, options);
  const { sources = Object.keys(NAMES), old = ['drive', 'docs'], beforePrepare = async () => {} } = options;
  await beforePrepare(site);
  commitAll(path.join(site.root, `${SITE}-frontend`));
  await site.prepare();
  for (const source of sources) await site.sync(source);
  await succeeded(site.startPreview(), 'first preview');
  const all = Object.values(await site.pages('preview')).map((entry) => entry.page_id);
  await succeeded(site.startPublish(all), 'publish');
  site.wholeRelease = await site.liveNow();
  const gone = old.flatMap((source) => site.idsOf(source));
  const expect = { live: site.wholeRelease };
  await site.done((caller) => caller.channels.unpublish({ site: SITE, pages: gone, expect }), 'unpublish');
  for (const source of old) await site.disable(source);
  await succeeded(site.startPreview(), 'second preview');
  return site;
}

export async function succeeded(running, what) {
  const operation = await running;
  assert.equal(operation.state, 'succeeded', `${what}: ${JSON.stringify(operation.error)}`);
  return operation.result;
}

/** The whole removal as the command does it: plan, remove, preview, plan, remove. */
export async function removeWhole(site, source) {
  await site.remove(source, (await site.plan(source)).expect);
  await succeeded(site.startPreview(), 'preview after the removal');
  return site.remove(source, (await site.plan(source)).expect);
}

/** The first step alone, as a command that stopped right after it leaves the site. `sources`: the settings it reads. */
export async function mark(site, source, sources = null) {
  const { expect } = await site.plan(source);
  return markRetired(await jobOf(site, source, { sources, revision: expect.revision }), expect, 'test');
}

/** What the steps of a removal work with; `store`: another one in place of the site's. */
export async function jobOf(site, source, { sources = null, revision = 'any', store = null } = {}) {
  const settings = await site.settings();
  const listed = sources ?? (await site.readSettings()).sites[0].sources;
  return {
    site: settings,
    store: store ?? openStore(settings.store),
    source,
    publishedPages: publishedPagesReader(settings),
    settings: async () => ({
      revision,
      sources: listed.map(({ id, plugin, enabled }) => ({ id, plugin, enabled: enabled !== false })),
    }),
    openContent: () => openSiteContentRoot(settings, { persistIdentity: false }),
    now: () => new Date(),
  };
}
