// A site whose releases are written by hand for the storage graph tests: records with the store's own shapes and
// keys, in any store (memory, a local folder, S3), with its two binding records. Digests are made of one number, so
// a test names an object by that number.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { contentReleaseId, contentReleaseRecord } from '@foliwake/versioned-repository/foliwake-records';

import { DEFAULT_LIMITS } from '../../dist/inspect/limits.js';

export const HEX = (n) => n.toString(16).padStart(64, '0');
export const SHA = (n) => `sha256:${HEX(n)}`;
export const SR = (n) => `sr_${n.toString(16).padStart(32, '0')}`;
export const CD = (n) => `cd_${HEX(n)}`;
export const copy = (n, ext = 'webp') => `media/${HEX(n)}.${ext}`;
export const body = (n) => `blobs/sha256/${HEX(n)}`;
export const usesKey = (n) => `bindings/v1/entities/uses/${HEX(n)}.json`;

export const SITE_ID = 'example';
const TARGET = 'test://example';

/** One page entry; `files` are data files by source name, `uses` the number of its uses record. */
export function page(id, { bodyOf, media = [], title = id, files, uses, markdown, source = bodyOf } = {}) {
  const metadata = { title, description: null, components: [] };
  if (files) metadata.files = files;
  if (uses !== undefined) metadata.entities = { versions: {}, uses: SHA(uses) };
  const entry = { page_id: id, body: SHA(bodyOf), metadata, media, source_digest: SHA(source) };
  return markdown === undefined ? entry : { ...entry, markdown: SHA(markdown) };
}

export const dataFile = (n, ext, extra = {}) => ({ sha256: HEX(n), ext, kind: ext, type: 'x/y', bytes: 10, ...extra });

const put = (store, key, value, type = 'application/json') =>
  store.putCreateOnly(key, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)), type);

export const putJson = put;

function siteRelease(n, content, parent, kind) {
  return {
    schema: 'site-release/1',
    site: SITE_ID,
    content_release: content,
    code_release: CD(n),
    html_contract: 2,
    parent: parent === null ? null : SR(parent),
    operation: { id: `op_${'0'.repeat(32)}`, kind, pages: [] },
    created_at: `2026-01-01T00:00:${String(n % 60).padStart(2, '0')}.000Z`,
  };
}

const refOf = (channel, n) => ({
  schema: 'site-ref/1',
  site: SITE_ID,
  channel,
  generation: n,
  site_release: SR(n),
  operation: `op_${'0'.repeat(32)}`,
  committed_at: '2026-01-02T00:00:00.000Z',
});

/** Writes a content release under `prefix`; its ID. A record that is there already is kept. */
export async function putContent(store, entries, prefix = '') {
  const record = contentReleaseRecord(entries, 2);
  const id = contentReleaseId(record);
  await put(store, `${prefix}content-releases/${id}.json`, record);
  return id;
}

/** The objects the entries name, each with a small body; `except` leaves some out. */
async function putObjects(store, entries, prefix, except) {
  for (const entry of Object.values(entries)) {
    const keys = [`${prefix}blobs/sha256/${entry.body.slice(7)}`, ...entry.media];
    if (entry.markdown) keys.push(`${prefix}markdown/sha256/${entry.markdown.slice(7)}`);
    for (const key of keys) if (!except.has(key)) await put(store, key, `bytes of ${key}`, 'text/plain');
    const uses = entry.metadata.entities?.uses;
    if (uses) await put(store, `bindings/v1/entities/uses/${uses.slice(7)}.json`, { schema: 'binding-uses/1' });
  }
}

/**
 * A live history of `releases` (each the entries of one release, the oldest first; release numbers from 1) and an
 * optional `preview`. `missing`: object keys that are not stored. Answers the site an inspection opens.
 */
export async function makeSite(store, dir, { releases, preview, missing = [], store: config, target = TARGET } = {}) {
  const except = new Set(missing);
  const binding = { site: SITE_ID, storage_target: target, created_at: '2026-01-01T00:00:00.000Z', adopted: false };
  await put(store, 'site.json', { schema: 'site-binding/1', ...binding });
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'site-binding.json'), JSON.stringify({ schema: 'site-state-binding/1', ...binding }));
  let before = null;
  const contents = [];
  for (const [i, entries] of releases.entries()) {
    await putObjects(store, entries, '', except);
    const id = await putContent(store, entries);
    const kind = id === contents.at(-1) ? 'code_release' : 'content_publish';
    contents.push(id);
    await put(store, `site-releases/${SR(i + 1)}.json`, siteRelease(i + 1, id, before, kind));
    before = i + 1;
  }
  if (before !== null) await put(store, 'refs/live.json', refOf('live', before));
  if (preview) await putPreview(store, preview, except);
  const place = config ?? { endpoint: 'https://s3.example.com', bucket: 'b' };
  const site = {
    id: SITE_ID,
    storageTarget: target,
    stateDir: dir,
    dbPath: path.join(dir, 'none.sqlite'),
    store: place,
  };
  return { site, contents };
}

const PREVIEW_NUMBER = 900;

async function putPreview(store, entries, except) {
  await putObjects(store, entries, 'preview/', except);
  const id = await putContent(store, entries, 'preview/');
  const record = siteRelease(PREVIEW_NUMBER, id, null, 'preview');
  await put(store, `preview/site-releases/${SR(PREVIEW_NUMBER)}.json`, record);
  await put(store, 'refs/preview.json', refOf('preview', PREVIEW_NUMBER));
}

/** Hides nothing: for tests of what an answer says. */
export const OPEN = { text: (value) => value, name: (value) => value };

/** A request for `pages` (IDs, or paths that start with a slash). */
export function requestOf(site, pages, options = {}) {
  const selectors = pages.map((one) => (one.startsWith('/') ? { path: one } : { id: one }));
  const { limits, ...rest } = options;
  const asked = { site, selectors, channel: 'live', at: null, diff: false, refresh: false };
  const request = { ...asked, disclosure: OPEN, ...rest };
  return { ...request, limits: { ...DEFAULT_LIMITS, ...limits } };
}

/** A store that counts and logs its calls. */
export function spied(store) {
  const calls = [];
  const view = {};
  for (const name of ['get', 'head', 'getStream', 'readBounded']) {
    if (typeof store[name] !== 'function') continue;
    view[name] = (key, ...rest) => {
      calls.push([name, key]);
      return store[name](key, ...rest);
    };
  }
  return { store: view, calls, count: (name) => calls.filter(([call]) => call === name).length };
}

/**
 * `store` with records answered otherwise: `changes()` gives a function by key, or undefined. The function gets the
 * parsed record and answers what stands in its place, or throws what the store throws.
 */
export function tampered(store, changes) {
  const readBounded = async (key, ...rest) => {
    const change = changes()[key];
    const read = await store.readBounded(key, ...rest);
    if (change === undefined) return read;
    const body = Buffer.from(JSON.stringify(change(read.status === 'ok' ? JSON.parse(read.body.toString()) : null)));
    return { ...read, body };
  };
  return { ...store, readBounded };
}

export const nodeOf = (graph, id) => graph.nodes.find((node) => node.id === id);
export const objectOf = (graph, key) => nodeOf(graph, `object:${key}`);
