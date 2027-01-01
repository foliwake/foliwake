// Sites whose live code asks for a sitemap. A test stores such code directly, without a Git commit for each variant:
// a prepared code release with other settings files, and the record of its revision.
import assert from 'node:assert/strict';
import { SITE_FILE, parseSiteConfig } from '@foliwake/release-formats/site-config';
import { parseSitemapManifest, sitemapManifestKey } from '@foliwake/release-formats/sitemap-files';
import { sitemapKey } from '@foliwake/release-formats/indexes';
import { createMemoryStore } from '../../dist/store/memory.js';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import {
  codeFileKey,
  codeProvenanceKey,
  codeProvenanceRecord,
  codeReleaseId,
  codeReleaseKey,
} from '../../dist/publish/records.js';
import { live, makeWorkspace, open, readJson, writeContent } from './helpers.js';

export const ASKS = 'version: 1\nsitemap: true\n';
export const REVISION = `git:${'5'.repeat(40)}`;

/** Stores the code release `base` with `files` in place of its own; the ID of the new one. */
export async function storeCode(store, base, files, { prepared = false } = {}) {
  const record = await readJson(store, codeReleaseKey(base));
  const bodies = new Map(Object.entries(files).map(([file, text]) => [file, Buffer.from(text)]));
  if (prepared) {
    const { config, problems } = parseSiteConfig(bodies.get(SITE_FILE));
    assert.ok(config, problems?.join('\n'));
    record.site_settings = { version: 1, min_reader: 1, config };
  } else if (bodies.has(SITE_FILE)) {
    // File-only variants exercise the legacy reader, including its exact read counts.
    delete record.site_settings;
  }
  for (const [file, bytes] of bodies) record.files[file] = digestBytes(bytes);
  const id = codeReleaseId(record);
  for (const file of Object.keys(record.files)) {
    const body = bodies.get(file) ?? (await store.get(codeFileKey(base, file))).body;
    await store.putCreateOnly(codeFileKey(id, file), body);
  }
  await store.putCreateOnly(codeReleaseKey(id), canonicalBytes(record), 'application/json');
  const provenance = codeProvenanceRecord(id, REVISION, null);
  await store.putCreateOnly(codeProvenanceKey(id, REVISION.slice(4)), canonicalBytes(provenance), 'application/json');
  return id;
}

export const page = (id, { path = `/${id}`, more = '', text = id } = {}) =>
  `---\nid: ${id}\npath: ${path}\ntitle: ${id}\n${more}---\n\n# ${id}\n\n${text}\n`;

/** A live site with the pages `a` and `b`, and `release(files)`, which makes code with these settings files live. */
export async function sitemapSite(
  t,
  { store = createMemoryStore(), liveUrl = 'https://www.example.com', ...options } = {},
) {
  const ws = await makeWorkspace();
  const publisher = await open(ws, store, { liveUrl, ...options });
  t.after(() => publisher.close());
  await publisher.init({ requestedBy: 'test' });
  const plain = (await live(store)).sr.code_release;
  const write = (id, how) => writeContent(ws, `${id}.md`, page(id, how));
  const publish = async (...ids) => publisher.publish({ pages: ids, requestedBy: 'test' });
  const release = async (files = { [SITE_FILE]: ASKS }, settings) => {
    const codeRelease = await storeCode(store, plain, files, settings);
    const result = await publisher.promoteCode({ codeRelease, sourceRevision: REVISION, requestedBy: 'test' });
    return { ...result, codeRelease };
  };
  await write('a');
  await write('b');
  await publish('a', 'b');
  return { ws, store, publisher, plain, write, publish, release };
}

/** The sitemap of the live release: its field, its manifest, and the addresses in its parts; null: it has none. */
export async function liveSitemap(store) {
  const { sr } = await live(store);
  if (!sr.sitemap_files?.manifest) return null;
  const manifest = parseSitemapManifest((await store.get(sitemapManifestKey(sr.sitemap_files.manifest))).body);
  const bodies = await Promise.all(manifest.parts.map(([, digest]) => store.get(sitemapKey(digest))));
  const text = bodies.map(({ body }) => body.toString('utf8')).join('');
  return { entry: sr.sitemap_files, manifest, urls: [...text.matchAll(/<loc>([^<]*)<\/loc>/g)].map(([, url]) => url) };
}

/** `store`, where the keys put into `gone` are not there until they are written again. */
export function losingStore(store) {
  const gone = new Set();
  const unless =
    (read, missing) =>
    (key, ...rest) =>
      gone.has(key) ? Promise.resolve(missing) : read(key, ...rest);
  const lost = {
    ...store,
    get: unless(store.get, { status: 'missing' }),
    head: unless(store.head, { status: 'missing' }),
    readBounded: unless(store.readBounded, { status: 'missing' }),
    getStream: unless(store.getStream, { status: 'missing' }),
    async putCreateOnly(key, ...rest) {
      const isBack = gone.delete(key);
      const result = await store.putCreateOnly(key, ...rest);
      return isBack ? { status: 'created', token: result.token ?? '"back"' } : result;
    },
  };
  return { store: lost, gone };
}
