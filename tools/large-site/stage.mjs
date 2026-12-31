// A large site ready to work on, in one process: the site live in a store in memory, its Markdown in a folder that is
// a source with page identity, and the operations of a person: preview pages, publish them, go back. It is the path a
// server takes, from the check of the page owners to the reference write, without a server around it.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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

const localSource = (id, owns) => ({ id, plugin: 'local-markdown', owns, settings: { root: `./${id}` } });

async function siteInWorkspace(dir, languages) {
  const registry = await registryOf(await installPlugins(path.join(dir, 'plugins')));
  // A second source: page owners are kept only for a site with several.
  const owned = languages.map((lang) => `/${lang}`);
  const sources = [localSource('content', ['=/', ...owned]), localSource('notes', ['/notes'])];
  return { registry, config: { ...makeSite({ dir, sources, registry, id: SITE }), dbPath: dbIn(dir) } };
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
async function withContent({ dir, store, config, registry }, work) {
  const publishedPages = storePagesReader(store, SITE);
  const content = await resolveContentRoot(config, { registry, persistIdentity: true, publishedPages });
  try {
    const { root: contentRoot, sourceRoots, pinWithLinks, mapper } = content;
    const from = { contentRoot, sourceRoots, pinWithLinks, mapper };
    const publisher = await open(dir, store, { ...from, maxRecordBytes: MAX_RECORD_BYTES });
    try {
      return await work(publisher);
    } finally {
      publisher.close();
    }
  } finally {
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
  return {
    edit: (page, revision) => writePage(folder, page, revision),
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
 * have a file, so that the work on the releases is seen without the reading of the folder.
 */
export async function openStage({ inFolder = false, files = Infinity, ...options }) {
  const site = largeSite(options);
  const dir = await makeWorkspace({ content: false });
  const { objects, settings } = await newStore(dir, inFolder);
  await startSite(dir, objects);
  const folder = path.join(dir, 'content');
  await writeFolder({ ...site, pages: site.pages.slice(0, files) }, folder);
  const { store, measure } = workCounter(objects);
  const context = { dir, store, ...(await siteInWorkspace(dir, site.languages)) };
  await withContent(context, () => null); // the source takes its page IDs before a release has them
  await putLive(objects, site);
  const config = { ...context.config, store: settings };
  return { site, store, config, measure, ...operations(context, folder), close: cleanupAll };
}
