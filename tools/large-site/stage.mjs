// A large site ready to work on, in one process: the site live in a store in memory, its Markdown in a folder that is
// a source with page identity, and the operations of a person: preview pages, publish them, go back. It is the path a
// server takes, from the check of the page owners to the reference write, without a server around it.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { syncSource } from '../../dist/sources/coordinator.js';
import { resolveContentRoot } from '../../dist/sources/snapshots.js';
import { storePagesReader } from '../../dist/sources/provenance.js';
import { ensureBucket, openStore } from '../../dist/store/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, dbIn, editFile, makeWorkspace, open } from '../../test/publish/helpers.js';
import { installPlugins, makeSite, registryOf } from '../../test/sources/helpers.js';
import { putLive } from './releases.mjs';
import { largeSite, writeFolder, writePage } from './site.mjs';
import { workCounter } from './work.mjs';

const SITE = 'local';
/** Large enough for every size measured: the size of a release is not what is looked at here. */
const MAX_RECORD_BYTES = 256 * 1024 * 1024;
const HOME = '---\nid: home\npath: /\ntitle: Home\n---\n\n# Home\n';
const NOTE = '---\nid: note\npath: /notes/first\ntitle: Note\n---\n\n# Note\n';

/** Budgets of a sync that no size measured here reaches: what is looked at is the work after it. */
const SYNC = {
  limits: { maxItems: 1_000_000, maxRequests: 10_000_000 },
  maxSnapshotBytes: 2 ** 36,
  timeoutMs: 3_600_000,
};

/**
 * How the site gets its content. `folders`: two project folders, read as they are at each operation. `synced`: the
 * same two as folders that were sent to the server, each synced into a snapshot like a Git or Drive source. `single`:
 * one such source that owns the whole site.
 */
const SOURCES = {
  folders: { plugin: 'local-markdown', single: false },
  synced: { plugin: 'cli-push', single: false },
  single: { plugin: 'cli-push', single: true },
};

function sourcesOf(kind, languages) {
  const { plugin, single } = SOURCES[kind];
  const source = (id, owns) => ({ id, plugin, owns, settings: { root: `./${id}` } });
  if (single) return [source('content', ['/'])];
  // A second source: page owners are kept only for a site with several.
  const owned = languages.map((lang) => `/${lang}`);
  return [source('content', ['=/', ...owned]), source('notes', ['/notes'])];
}

async function siteInWorkspace(dir, languages, kind) {
  const registry = await registryOf(await installPlugins(path.join(dir, 'plugins')));
  const sources = sourcesOf(kind, languages);
  return { registry, config: { ...makeSite({ dir, sources, registry, id: SITE }), dbPath: dbIn(dir) } };
}

/** Syncs the sources that are read from snapshots, so that each has its selected one. */
async function syncSources({ config, registry, store }, only = null) {
  const publishedPages = storePagesReader(store, SITE);
  for (const { id, plugin } of config.sources) {
    if (plugin === 'local-markdown' || (only !== null && only !== id)) continue;
    const synced = await syncSource(config, id, { registry, publishedPages, minFreeBytes: 0, ...SYNC });
    if (!synced.accepted) throw new Error(`the sync of ${id} was not accepted: ${synced.code} ${synced.message}`);
  }
}

function succeeded(result) {
  if (result.state === 'committed' || result.state === 'done') return result;
  throw new Error(`the operation did not succeed: ${JSON.stringify(result)}`);
}

async function startSite(dir, store) {
  await mkdir(path.join(dir, 'content'));
  await mkdir(path.join(dir, 'notes'));
  await writeFile(path.join(dir, 'content', 'index.md'), HOME);
  await writeFile(path.join(dir, 'notes', 'first.md'), NOTE);
  const publisher = await open(dir, store);
  try {
    succeeded(await publisher.init({ requestedBy: 'large-site' }));
  } finally {
    publisher.close();
  }
}

/** Opens the content as an operation does, does `work` with a publisher over it, and closes both. */
async function withContent({ dir, store, config, registry, reading = {}, pin = null }, work) {
  const publishedPages = storePagesReader(store, SITE);
  const content = await resolveContentRoot(config, { registry, persistIdentity: true, publishedPages, ...reading });
  const pinned = pin === null ? null : await pin(content);
  try {
    const { sourceRoots, pinWithLinks, mapper, known } = content;
    const from = { contentRoot: pinned?.contentRoot ?? content.root, sourceRoots, pinWithLinks, mapper, known };
    const publisher = await open(dir, store, { ...from, maxRecordBytes: MAX_RECORD_BYTES });
    try {
      return await work(publisher);
    } finally {
      publisher.close();
    }
  } finally {
    await pinned?.remove();
    await content.dispose();
  }
}

/** A store in memory, or in a folder, which the readers that open a site's store by its settings need. */
async function newStore(dir, inFolder) {
  if (!inFolder) return { objects: createMemoryStore(), settings: null };
  const settings = { endpoint: pathToFileURL(path.join(dir, 'storage')).href, bucket: SITE };
  const objects = openStore(settings);
  await ensureBucket(objects, { create: true });
  return { objects, settings };
}

/** New code for the site: a commit that changes a style. */
async function changeCode(dir) {
  await editFile(dir, 'styles/styles.css', (text) => `${text}\n/* changed */\n`);
  commitCode(dir, 'changed code');
}

/** What a person does with the site; each opens the content and a publisher, and fails unless it succeeded. */
function operations(context, folder) {
  const { dir } = context;
  const requestedBy = 'large-site';
  const run = (work) => withContent(context, async (publisher) => succeeded(await work(publisher)));
  const write = (page, revision) => writePage(folder, page, revision);
  const sync = (source) => syncSources(context, source);
  const edit = async (page, revision) => {
    await write(page, revision);
    await sync('content');
  };
  return {
    edit,
    write,
    sync,
    changeCode: () => changeCode(dir),
    openContent: () => withContent(context, () => null),
    preview: (pages) => run((publisher) => publisher.preview({ pages, requestedBy })),
    publish: (pages, more = {}) => run((publisher) => publisher.publish({ pages, requestedBy, ...more })),
    unpublish: (pages) => run((publisher) => publisher.unpublish({ pages, requestedBy })),
    rollback: (to) => run((publisher) => publisher.rollback({ to, requestedBy })),
    prepareCode: () => run((publisher) => publisher.prepareCode({ requestedBy })),
    promoteCode: (codeRelease) => run((publisher) => publisher.promoteCode({ codeRelease, requestedBy })),
    prepareMigration: (codeRelease) => run((publisher) => publisher.prepareMigration({ codeRelease, requestedBy })),
    commitMigration: (preview) => run((publisher) => publisher.commitMigration({ preview, requestedBy })),
    recover: () => withContent(context, (publisher) => publisher.recover({ requestedBy })),
  };
}

/**
 * A site of `pages` pages, live, with its folder; `close()` removes the folder. `files`: only so many of the pages
 * have a file, so that the work on the releases is seen without the reading of the folder. `sources`: how the content
 * comes (SOURCES); with snapshots, `edit` syncs the source after it wrote the page, and `write` leaves that to `sync`.
 * `reading`: options of the content root (resolveContentRoot), to read it another way. `pin`: given the content root,
 * makes the folder the publisher reads in its place, `{ contentRoot, remove }`.
 */
export async function openStage({ inFolder = false, files = Infinity, sources = 'folders', ...options }) {
  const { reading, pin, ...shape } = options;
  const site = largeSite(shape);
  const dir = await makeWorkspace({ content: false });
  const { objects, settings } = await newStore(dir, inFolder);
  await startSite(dir, objects);
  const folder = path.join(dir, 'content');
  await writeFolder({ ...site, pages: site.pages.slice(0, files) }, folder);
  const { store, measure } = workCounter(objects);
  const context = { dir, store, reading, pin, ...(await siteInWorkspace(dir, site.languages, sources)) };
  await syncSources(context);
  await withContent(context, () => null); // the source takes its page IDs before a release has them
  await putLive(objects, site);
  const config = { ...context.config, store: settings };
  return { site, store, config, measure, ...operations(context, folder), close: cleanupAll };
}
