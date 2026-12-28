// A Git workspace whose pages name pictures and files of a media catalog, with a real publisher and a real journal over
// one memory store, for the tests of `asset:` references (media-catalog.md §6, §7). Not a test file: the tests import
// it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import { newItemId, newRequestId, objectKeyOf, requestTime } from '../../dist/catalog/index.js';
import { StoreError } from '../../dist/store/errors.js';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from '../integration/helpers.js';
import { catalogOf } from './journal-helpers.js';

export const T = { timeout: 180_000 };
export const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
export const codeOf = (result) => result.error?.code ?? result.code;
export const SCOPE = { org: 'default', site: 'test' };

export const page = (id, body, fields = '') =>
  `---\nid: ${id}\npath: /${id}\ntitle: ${id}\n${fields}---\n\n# ${id}\n\n${body}\n`;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A PNG of one colour, so that every one has other bytes. */
export const picture = (width, height, background) =>
  sharp({ create: { width, height, channels: 3, background } })
    .png()
    .toBuffer();

/** Changes of a catalog over `store`, each committed at once; the bytes of a version go to the store first. */
export function catalogEditor(store, scope = SCOPE) {
  const catalog = catalogOf(store, scope);
  const commit = async (change) => {
    const at = requestTime(new Date());
    const answer = await catalog.commit({ id: newRequestId(at), by: 'acct_0123456789abcdef', changes: [change] });
    assert.equal(answer.outcome ?? answer.status ?? 'applied', 'applied', JSON.stringify(answer));
  };
  const stored = async (bytes, format = { ext: 'png', class: 'private' }) => {
    const version = { sha256: sha256(bytes), bytes: bytes.length, ...format };
    await store.putCreateOnly(objectKeyOf(version), bytes, 'image/png');
    return version;
  };
  const versionOf = (bytes, { size, ...format }) =>
    size === undefined
      ? stored(bytes, { class: 'media', ...format })
      : { sha256: sha256(bytes), bytes: size, class: 'media', ...format };
  const itemOf = async (id) => (await catalog.read()).state.items[id];
  const expect = async (id) => ({ rev: (await itemOf(id)).rev });
  return {
    catalog,
    itemOf,
    /** A new item; returns its id. */
    async create(at, bytes, alt) {
      const item = newItemId(scope);
      const fields = alt === undefined ? {} : { alt };
      await commit({ op: 'item.create', item, kind: 'image', path: at, title: at, version: await stored(bytes) });
      if (alt !== undefined) await commit({ op: 'item.edit', item, expect: await expect(item), set: { fields } });
      return item;
    },
    /**
     * A new item that is no picture: `format` is `{kind, ext, original?}`. With `size` the version says so and nothing
     * is stored, for a file too large to make.
     */
    async createFile(at, bytes, { kind, ...format }) {
      const item = newItemId(scope);
      const version = await versionOf(bytes, format);
      await commit({ op: 'item.create', item, kind, path: at, title: at, version });
      return item;
    },
    async replaceFile(item, bytes, format) {
      await commit({ op: 'version.add', item, expect: await expect(item), version: await versionOf(bytes, format) });
    },
    async replace(item, bytes) {
      await commit({ op: 'version.add', item, expect: await expect(item), version: await stored(bytes) });
    },
    async editAlt(item, alt) {
      await commit({ op: 'item.edit', item, expect: await expect(item), set: { fields: { alt } } });
    },
    async tag(item, tags) {
      await commit({ op: 'item.edit', item, expect: await expect(item), set: { tags } });
    },
    async trash(item) {
      await commit({ op: 'item.trash', item, expect: await expect(item) });
    },
    async restore(item) {
      await commit({ op: 'item.restore', item, expect: await expect(item) });
    },
    async move(item, to) {
      await commit({ op: 'item.move', item, expect: await expect(item), to });
    },
  };
}

/**
 * A view of `store` that answers for the keys in `faults`: 'missing', other bytes (a Buffer), or a failure of the
 * store (an Error).
 */
export function faultyStore(store) {
  const faults = new Map();
  const answer = (key, shown, plain) => {
    const fault = faults.get(key);
    if (fault === undefined) return plain();
    if (fault instanceof Error) throw fault;
    return fault === 'missing' ? { status: 'missing' } : shown(fault);
  };
  const views = {
    get: async (key, ...rest) =>
      answer(
        key,
        (body) => ({ status: 'ok', body, token: null }),
        () => store.get(key, ...rest),
      ),
    head: async (key) =>
      answer(
        key,
        (body) => ({ status: 'ok', size: body.length, contentType: null }),
        () => store.head(key),
      ),
  };
  const proxy = new Proxy(store, {
    get(target, property) {
      if (Object.hasOwn(views, property)) return views[property];
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { store: proxy, faults };
}

/** What may be wrong with a stored original. */
export const ORIGINAL_FAULTS = {
  missing: 'missing',
  'other bytes': Buffer.from('other'),
  'a storage that does not answer': new StoreError('unavailable', 'test: GET bucket/private/secret failed'),
};

async function json(store, key) {
  const object = await store.get(key);
  return object.status === 'ok' ? JSON.parse(object.body.toString('utf8')) : null;
}

/** The entries by page of the release a reference names (live or preview); {} when it has none. */
export async function entriesAt(store, channel) {
  const prefix = channel === 'preview' ? 'preview/' : '';
  const ref = await json(store, `refs/${channel}.json`);
  if (ref === null) return {};
  const sr = await json(store, `${prefix}site-releases/${ref.site_release}.json`);
  const cr = await json(store, `${prefix}content-releases/${sr.content_release}.json`);
  return Object.fromEntries(Object.values(cr.entries).map((entry) => [entry.page_id, entry]));
}

/** The uses record an entry names. */
export const usesOf = async (store, entry) =>
  (await json(store, `bindings/v1/assets/uses/${entry.metadata.assets.uses.slice('sha256:'.length)}.json`)).uses;

/**
 * A site with the given pages (id → body), committed and initialized. `items` is called with the catalog's editor
 * before that; `names`: the snapshot's names by page source, as a synced source has them; absent: a working folder.
 */
export async function assetSite({ pages, options = {}, store = createMemoryStore(), names = async () => null }) {
  const workspace = await createWorkspace();
  await mkdir(workspace.file('content'), { recursive: true });
  const write = (id, body, fields) => workspace.write(`content/${id}.md`, page(id, body, fields));
  for (const [id, body] of Object.entries(pages)) await write(id, body);
  await workspace.commit('site');
  const editor = catalogEditor(store);
  const reads = { catalog: 0 };
  const catalog = {
    read: () => {
      reads.catalog += 1;
      return editor.catalog.read();
    },
  };
  const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
  const assets = { catalog, names: () => names, maxBytes: 20 * 1024 * 1024 };
  const base = { store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5, assets };
  const open = (more = {}) => createPublisher({ ...base, ...options, ...more });
  const site = {
    workspace,
    store,
    editor,
    reads,
    write,
    publisher: await open(),
    json: (key) => json(store, key),
    entries: (channel) => entriesAt(store, channel),
    uses: (entry) => usesOf(store, entry),
    body: async (entry, prefix = 'preview/') =>
      (await store.get(`${prefix}blobs/sha256/${entry.body.slice('sha256:'.length)}`)).body.toString('utf8'),
    another: (more = {}) => open({ dbPath: path.join(workspace.cwd, '.foliwake', 'other.sqlite'), hooks: {}, ...more }),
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
