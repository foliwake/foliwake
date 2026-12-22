// A Git workspace with a collection `events` read from a JSON table of its content folder, and a real publisher over
// a memory store, for the tests of bound pages (structured-content.md §6). Not a test file: the tests import it.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import { folderReading } from '../../dist/collections/reading.js';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { secretMatcher } from '../../dist/tabular/site-secrets.js';
import { createWorkspace } from '../integration/helpers.js';

export const T = { timeout: 180_000 };
export const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
export const codeOf = (result) => result.error?.code ?? result.code;

/** A model of events: a key, a public title shown as the label, a private `ready` flag. */
export const MODEL = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', required: true, public: true },
    { name: 'ready', type: 'bool' },
  ],
  display: { label: 'title' },
};

/** The collection `events`: every row public unless `rows` says otherwise; `fields` maps model fields to columns. */
export const collection = ({ rows, fields } = {}) => ({
  schema: 'foliwake-collection/1',
  model: 'event',
  from: { path: 'data/events.json' },
  ...(fields ? { fields } : {}),
  rows: rows ?? { acknowledge: 'every row of events is public' },
});

export const READY = { when: { field: 'ready', equals: true } };

export const ROWS = [
  { id: 'qld-1859', title: 'Queensland', ready: true },
  { id: 'nsw-1788', title: 'New South Wales', ready: true },
];

export const page = (id, body) => `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n---\n\n# ${id}\n\n${body}\n`;

async function json(store, key) {
  const object = await store.get(key);
  return object.status === 'ok' ? JSON.parse(object.body.toString('utf8')) : null;
}

/** The entry of a page in the release a reference names (live or preview); null when it has none. */
async function entryAt(store, channel, pageId) {
  const prefix = channel === 'preview' ? 'preview/' : '';
  const ref = await json(store, `refs/${channel}.json`);
  if (ref === null) return null;
  const sr = await json(store, `${prefix}site-releases/${ref.site_release}.json`);
  const cr = await json(store, `${prefix}content-releases/${sr.content_release}.json`);
  return Object.values(cr.entries).find((entry) => entry.page_id === pageId) ?? null;
}

/** The workspace's code: the model and the collection config. */
export async function writeCode(workspace, { model = MODEL, config = collection() } = {}) {
  await mkdir(workspace.file('models'), { recursive: true });
  await mkdir(workspace.file('collections'), { recursive: true });
  await workspace.write('models/event.json', JSON.stringify(model));
  await workspace.write('collections/events.json', JSON.stringify(config));
}

/**
 * A site with the collection, the given pages and rows, committed and initialized. `options`: more publisher
 * options (hooks, image loading); `secrets`: the site's credential values, an array a test may change; `files`: more
 * files of the workspace by path (another model, collection or table). Tables are read from the working folder, as a
 * Markdown folder source does.
 */
export async function entitySite({
  pages,
  rows = ROWS,
  code = {},
  options = {},
  store = createMemoryStore(),
  secrets = [],
  files = {},
}) {
  const workspace = await createWorkspace();
  await mkdir(workspace.file('content/data'), { recursive: true });
  await writeCode(workspace, code);
  await workspace.write('content/data/events.json', JSON.stringify(rows));
  for (const [id, body] of Object.entries(pages)) await workspace.write(`content/${id}.md`, page(id, body));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(workspace.file(file)), { recursive: true });
    await workspace.write(file, text);
  }
  await workspace.commit('site');
  const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
  const base = { store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 };
  const open = async (more = {}) => {
    // The site's credential values, read again for every preparation (a test may add one: a rotation).
    const collections = { ...folderReading(workspace.file('content')), secrets: async () => secretMatcher(secrets) };
    return createPublisher({ ...base, collections, ...options, ...more });
  };
  const site = {
    workspace,
    store,
    publisher: await open(),
    json: (key) => json(store, key),
    writeRows: (next) => workspace.write('content/data/events.json', JSON.stringify(next)),
    live: (pageId) => entryAt(store, 'live', pageId),
    preview: (pageId) => entryAt(store, 'preview', pageId),
    body: async (entry, prefix = '') =>
      (await store.get(`${prefix}blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8'),
    /** Another publisher over the same store with its own state database (another machine). */
    another: () => open({ dbPath: path.join(workspace.cwd, '.foliwake', 'other.sqlite'), hooks: {} }),
    /** Closes the publisher and opens another one over the same store and state, with more options. */
    async reopen(more) {
      site.publisher.close();
      site.publisher = await open(more);
    },
    async close() {
      site.publisher?.close();
      await workspace.remove();
    },
  };
  done(await site.publisher.init({ requestedBy: 'test' }));
  return site;
}

/** A preview of the given pages (all when absent); returns its site release. */
export async function previewed(site, pages) {
  const result = await site.publisher.preview({ requestedBy: 'test', ...(pages ? { pages } : {}) });
  done(result);
  return result.siteRelease;
}

/** A reviewed publication of `pages` from the preview `siteRelease`. */
export function publishReviewed(site, pages, siteRelease) {
  return site.publisher.publish({ pages, requestedBy: 'test', expect: { preview: siteRelease } });
}

/** New code committed in the workspace and prepared; returns its code release ID. */
export async function preparedCode(site, code, message) {
  await writeCode(site.workspace, code);
  await site.workspace.commit(message);
  const prepared = await site.publisher.prepareCode({ requestedBy: 'test' });
  done(prepared);
  return prepared.codeRelease;
}

/** A store whose `get` and `head` answer missing for the keys in `hidden`: an object lost from the store. */
export function hidingStore(store) {
  const hidden = new Set();
  const get = async (key, ...rest) => (hidden.has(key) ? { status: 'missing' } : store.get(key, ...rest));
  const head = async (key) => (hidden.has(key) ? { status: 'missing' } : store.head(key));
  const proxy = new Proxy(store, {
    get(target, property) {
      if (property === 'get') return get;
      if (property === 'head') return head;
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store: proxy, hidden };
}
