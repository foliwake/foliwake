// A disk cache of processed pages (F3, preview speed): a page whose own bytes, mapping and compile
// context are the ones a cached result was made from is not parsed again. buildSite still runs every
// site-level check (duplicate IDs and paths, link targets) over all pages: only processPage is skipped.
//
// What a cached result depends on, and how each is checked:
// - the page file: the digest of its bytes is part of the key. The file is read for it, unless the caller knows the
//   digest already (CachedPageInput `digest`: a file of a snapshot, by its manifest): then an unchanged page is not
//   opened at all. A result is only ever stored under the digest of the bytes it was made from: when such a file is
//   parsed, its bytes are hashed, and a file that does not have the told digest is told and not kept;
// - its path (`file`, `source`) and its source path mapping: part of the key;
// - the engine build and the compile context (code release, dialect, soft checks…): `context`;
// - a rendered page's images: the digest of each (PageCache.digestOf) must equal the recorded one;
//   a page whose result depends on the file system in another way (an image not found or outside
//   the root, any data file or pointer problem) is never stored;
// - a rendered page's data links (src/content/page-data-inputs.ts): the digest of each data file, record,
//   companion file and narration sidecar, or its absence (null), must be what was recorded. The data setting
//   itself is in `context` (src/files/kinds.ts dataCacheContext);
// - a rendered page's items of the media catalog (page-assets.ts): the item, version and alt text of each reference
//   must be the recorded ones. A page with a problem of one is never stored.
// Entries are plain files under `<stateDir>/cache/pages` (a cache: losing them costs time only), named
// by their key, written atomically; old ones are swept by age. Nothing durable, no locks (Cloud-ready).
import { mkdir, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { SHELL_LANG } from '@foliwake/release-formats/constants';

import { type Digest, digestBytes, sha256Hex } from '../shared/canonical.js';
import { engineIdentity } from '../shared/engine-identity.js';
import { DATA_NOT_ALLOWED } from './data-not-allowed.js';
import { pageDataDependencies } from './page-data-inputs.js';
import type { PageAssets } from './page-assets.js';
import type { PageMapping } from './page-mapping.js';
import type { ProcessedPage, RenderPagesFilter } from './page.js';
import { type SourceRead, readSourceHashed } from './page-source.js';

const SCHEMA = 'page-cache/1';
const DAY_MS = 24 * 60 * 60 * 1000;
/** An entry not written or refreshed for this long is swept. */
const ENTRY_TTL_MS = 14 * DAY_MS;
/** A hit on an entry older than this rewrites it, so pages still in use are never swept. */
const REFRESH_AFTER_MS = 3 * DAY_MS;
/** Diagnostics that depend on the file system beyond the page's own bytes and its listed images. */
const FILE_SYSTEM_CODES = new Set(['CONTENT_IMAGE_NOT_FOUND', 'CONTENT_IMAGE_OUTSIDE_ROOT', 'CONTENT_READ_FAILED']);

/** buildSite `pageCache`: where cached pages live and what they were compiled with. */
export interface PageCache {
  /** The cache folder (`<stateDir>/cache/pages`). */
  dir: string;
  /** Everything a page's result depends on besides its file, path and mapping (pageCacheContext). */
  context: string;
  /** Rendered pages are cached too (their media provider has no side effects); false: only unrendered ones. */
  rendered: boolean;
  /** The digest of a content-root-relative file (a rendered page's images); undefined: not cached. */
  digestOf?: ((source: string) => string | undefined) | undefined;
  /** How `asset:` references resolve now; absent: a rendered page that names an item is not cached. */
  assets?: PageAssets | null | undefined;
}

interface Entry {
  schema: typeof SCHEMA;
  at: number;
  rendered: boolean;
  /** A rendered page's images: content-root-relative path → digest. */
  images: Record<string, string>;
  /** Only on a page that links data files: each file it depends on → its digest, null when absent. */
  data?: Record<string, string | null>;
  /** Only on a page that names items of the media catalog: what each of its uses resolved to (assetStates). */
  assets?: string[];
  page: ProcessedPage;
}

/** One page of buildSite as processPage would make it. */
export interface CachedPageInput {
  absoluteFile: string;
  /** The content root; no result naming it or its parent folder (an absolute path) is stored. */
  contentRoot: string;
  file: string;
  source: string;
  mapping: PageMapping | null;
  renderPages: RenderPagesFilter | undefined;
  /** Where the page's art keys resolve (page.ts `artRoot`), content-root-relative; '' or absent: the content root. */
  artRoot?: string | undefined;
  /** The digest of the file's bytes when it is known without reading it; absent: the file is read. */
  digest?: Digest | undefined;
}

/**
 * The context of a cache: the engine build plus what the caller compiles with. Null (no caching) when
 * the engine has no build id (a run from sources: its code may change without a new build).
 */
export function pageCacheContext(kind: string, compile: Record<string, unknown>): string | null {
  const { build } = engineIdentity();
  if (build === null) return null;
  return sha256Hex(JSON.stringify([SCHEMA, build, kind, compile]));
}

/**
 * The page cache of a state directory for one kind of compilation, or null when the engine has no build id.
 * `compile`: what the caller compiles with (code release, dialect…), plain JSON.
 */
export function pageCacheIn(
  stateDir: string,
  kind: string,
  compile: Record<string, unknown>,
  rendered: Pick<PageCache, 'digestOf' | 'assets'> | null = null,
): PageCache | null {
  const context = pageCacheContext(kind, compile);
  if (context === null) return null;
  const dir = pageCacheDir(stateDir);
  return { dir, context, rendered: rendered !== null, digestOf: rendered?.digestOf, assets: rendered?.assets };
}

/** Makes the page: from its file, or from a reading of it that the cache made to know its bytes. */
export type ComputePage = (read?: SourceRead) => Promise<ProcessedPage>;

/** The page from the cache when its inputs are unchanged, else `compute()` (stored when cacheable). */
export async function cachedPage(
  cache: PageCache,
  input: CachedPageInput,
  compute: ComputePage,
): Promise<ProcessedPage> {
  const digest = input.digest ?? (await digestOfFile(input.absoluteFile));
  if (digest === null) return compute(); // processPage reports why it cannot be read
  const key = entryKey(cache, input, digest);
  const entry = await readEntry(cache, key);
  if (entry && isFresh(cache, input, entry) && (await hasSameAssets(cache, entry))) {
    if (Date.now() - entry.at > REFRESH_AFTER_MS) await touch(cache, key);
    return entry.page;
  }
  if (input.digest !== undefined) return parsedAsRead(cache, key, { ...input, digest: input.digest }, compute);
  const page = await compute();
  await storeEntry(cache, key, input, page);
  return page;
}

/**
 * A page whose digest was told, not read: it is parsed from its bytes, and its result is kept only when they are the
 * bytes of that digest. A file that somebody changed is parsed as it is, as before the digest was known, and told.
 */
async function parsedAsRead(
  cache: PageCache,
  key: string,
  input: CachedPageInput & { digest: Digest },
  compute: ComputePage,
): Promise<ProcessedPage> {
  const { read, digest } = await readSourceHashed(input.absoluteFile);
  const page = await compute(read);
  if (digest === input.digest) await storeEntry(cache, key, input, page);
  else if (digest !== null) await tellChanged(input.absoluteFile);
  return page;
}

/** One line for the log of the server: which file of which snapshot, by its real place. */
async function tellChanged(file: string): Promise<void> {
  const place = await realpath(file).catch(() => file);
  const what = 'this file of a synced source was changed by hand on the server and does not fit its snapshot';
  console.error(`[content] ${place}: ${what}. It is read as it is, and nothing of it is kept in the page cache.`);
}

/** The digest of the file as it is now; null when it cannot be read. */
function digestOfFile(file: string): Promise<Digest | null> {
  return readFile(file).then(digestBytes, () => null);
}

function entryKey(cache: PageCache, input: CachedPageInput, digest: Digest): string {
  const parts = [SCHEMA, cache.context, input.file, input.source, input.mapping, digest];
  // Only a page below a source folder of a combined root adds its art root: the other keys stay as they were.
  if (input.artRoot) parts.push(input.artRoot);
  return sha256Hex(JSON.stringify(parts));
}

function entryPath(cache: PageCache, key: string): string {
  return path.join(cache.dir, key.slice(0, 2), `${key}.json`);
}

async function readEntry(cache: PageCache, key: string): Promise<Entry | null> {
  try {
    const entry = JSON.parse(await readFile(entryPath(cache, key), 'utf8')) as Entry;
    return entry.schema === SCHEMA ? entry : null;
  } catch {
    return null; // missing or damaged: computed again
  }
}

// Whether a cached result is the one processPage would make now: rendered or not as buildSite asks,
// and a rendered page's images the same bytes.
function isFresh(cache: PageCache, input: CachedPageInput, entry: Entry): boolean {
  const render = renders(input, entry.page);
  if (render !== entry.rendered) return false;
  if (!render) return true;
  if (!cache.rendered || !cache.digestOf) return false;
  const sameImages = Object.entries(entry.images).every(([image, digest]) => cache.digestOf?.(image) === digest);
  return sameImages && sameData(cache, entry.data ?? {});
}

/** Whether every item a cached page names resolves as it did, before the page is reused. */
async function hasSameAssets(cache: PageCache, entry: Entry): Promise<boolean> {
  if (entry.assets === undefined) return true;
  return isDeepStrictEqual(await assetStates(cache, entry.page), entry.assets);
}

/**
 * What each use of a rendered page resolves to now: the item, its version and the alt text it offers, also where the
 * page wrote its own; null without a catalog to ask, or when a reference means nothing for its place any more.
 */
async function assetStates(cache: PageCache, { result }: ProcessedPage): Promise<string[] | null> {
  const states: string[] = [];
  for (const { as, occ, use } of result.assets?.uses ?? []) {
    const place = { reference: as, occ, use, source: result.source, pageId: result.id };
    const now = await cache.assets?.resolve(place);
    if (now?.kind !== 'bound') return null;
    states.push(JSON.stringify([now.item, now.n, now.version.sha256, now.alt(result.lang ?? SHELL_LANG)]));
  }
  return states;
}

function sameData(cache: PageCache, data: Record<string, string | null>): boolean {
  return Object.entries(data).every(([file, digest]) => (cache.digestOf?.(file) ?? null) === digest);
}

function renders(input: CachedPageInput, page: ProcessedPage): boolean {
  return input.renderPages ? input.renderPages({ id: page.result.id, source: input.source }) : true;
}

async function storeEntry(cache: PageCache, key: string, input: CachedPageInput, page: ProcessedPage) {
  const rendered = renders(input, page);
  if (rendered && !cache.rendered) return;
  const images = rendered ? imageDigests(cache, page) : {};
  if (images === null) return;
  if (page.result.diagnostics.some(dependsOnFileSystem)) return;
  const assets = page.result.assets === undefined ? undefined : await assetStates(cache, page);
  if (assets === null) return;
  const inputs = { images, ...dataDigests(cache, page), ...(assets === undefined ? {} : { assets }) };
  const entry: Entry = { schema: SCHEMA, at: Date.now(), rendered, ...inputs, page };
  // Serialized now: buildSite adds site-level diagnostics to the page afterwards.
  const json = JSON.stringify(entry);
  if (!isDeepStrictEqual(JSON.parse(json).page, page)) return; // not plain data (a Date, an undefined key)
  if (json.includes(path.dirname(input.contentRoot))) return; // an absolute path is not portable
  await writeAtomically(entryPath(cache, key), json);
}

function dependsOnFileSystem(diagnostic: { code: string }): boolean {
  const { code } = diagnostic;
  if (code === DATA_NOT_ALLOWED) return false; // told from the link and the site's settings, which the context has
  if (code === 'FILE_NOT_VERIFIED') return true; // a pointer whose file is checked later, with no change of the page
  // What the catalog said, or that it could not be asked: told again every time.
  if (code.startsWith('CONTENT_ASSET_')) return true;
  return FILE_SYSTEM_CODES.has(code) || code.startsWith('CONTENT_DATA_') || code.startsWith('CONTENT_POINTER_');
}

// The data dependencies of a page that links data files: their digests, null for a file that is not there.
function dataDigests(cache: PageCache, page: ProcessedPage): Pick<Entry, 'data'> {
  if (page.result.data === undefined) return {};
  const files = pageDataDependencies(page.result.data);
  return { data: Object.fromEntries(files.map((file) => [file, cache.digestOf?.(file) ?? null])) };
}

// The digest of every image a rendered page read; null when one is unknown.
function imageDigests(cache: PageCache, page: ProcessedPage): Record<string, string> | null {
  const images: Record<string, string> = {};
  for (const image of page.result.images) {
    const digest = cache.digestOf?.(image);
    if (digest === undefined) return null;
    images[image] = digest;
  }
  return images;
}

async function touch(cache: PageCache, key: string): Promise<void> {
  const entry = await readEntry(cache, key);
  if (!entry) return;
  await writeAtomically(entryPath(cache, key), JSON.stringify({ ...entry, at: Date.now() }));
}

// Temporary names without random bytes: a cache write must not change what the engine's random draws give
// (the golden compat sequences run with a deterministic generator).
let writes = 0;
const tmpName = (file: string): string => `${file}.${process.pid}.${Date.now()}.${(writes += 1)}.tmp`;

async function writeAtomically(file: string, text: string): Promise<void> {
  const tmp = tmpName(file);
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(tmp, text);
    await rename(tmp, file);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined); // a cache: a failed write costs time only
  }
}

/**
 * A value derived from bytes alone (`parts` name everything it depends on besides the engine build), kept in
 * the page cache of `stateDir`: read when present, else computed and stored. No build id: always computed.
 */
export async function cachedValue<T>(stateDir: string, parts: unknown[], compute: () => T): Promise<T> {
  const context = pageCacheContext('value', {});
  if (context === null) return compute();
  const file = path.join(pageCacheDir(stateDir), 'values', `${sha256Hex(JSON.stringify([context, ...parts]))}.json`);
  const stored = await readFile(file, 'utf8').then(
    (text) => JSON.parse(text) as { value: T },
    () => null,
  );
  if (stored) return stored.value;
  const value = compute();
  await writeAtomically(file, JSON.stringify({ value }));
  return value;
}

/** The page cache folder of a state directory. */
export function pageCacheDir(stateDir: string): string {
  return path.join(stateDir, 'cache', 'pages');
}

/** Removes entries not written or refreshed for ENTRY_TTL_MS; at most once a day per folder. */
export async function sweepPageCache(dir: string, now = Date.now()): Promise<number> {
  const marker = path.join(dir, '.swept');
  const last = await stat(marker).then(
    (s) => s.mtimeMs,
    () => null,
  );
  if (last !== null && now - last < DAY_MS) return 0;
  let removed = 0;
  for (const shard of await readdir(dir).catch(() => [] as string[])) {
    if (shard.startsWith('.')) continue;
    removed += await sweepShard(path.join(dir, shard), now);
  }
  await writeAtomically(marker, '');
  await utimes(marker, now / 1000, now / 1000).catch(() => undefined);
  return removed;
}

async function sweepShard(shard: string, now: number): Promise<number> {
  let removed = 0;
  for (const name of await readdir(shard).catch(() => [] as string[])) {
    const file = path.join(shard, name);
    const info = await stat(file).catch(() => null);
    if (!info || now - info.mtimeMs < ENTRY_TTL_MS) continue;
    await rm(file, { force: true });
    removed += 1;
  }
  return removed;
}
