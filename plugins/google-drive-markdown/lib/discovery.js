// Discovery of a google-drive-markdown scan: the whole tree below the root
// folder is listed (tree.js), every Markdown file read once (read-markdown.js),
// and the pages grouped by native ID into the scan the engine lists
// (listItems: item descriptors with content fingerprints, fingerprints.js).
import { randomBytes } from 'node:crypto';

import { rootFolder } from './drive-api.js';
import * as errors from './errors.js';
import { itemFingerprint } from './fingerprints.js';
import { DOWNLOADS_AT_ONCE, MAX_PATH, MEDIA_TYPES } from './policy.js';
import { readMarkdown } from './read-markdown.js';
import { collidedItems, docFingerprint, docItem } from './readers/doc-items.js';
import { listedById } from './readers/doc-scope.js';
import { listTree } from './tree.js';

/**
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {import('foliwake/plugin-api').SourceSession} SourceSession
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {import('./plugin.js').Session} Session
 * @typedef {import('./tree.js').Entry} Entry
 * @typedef {import('./read-markdown.js').PageItem} PageItem
 * @typedef {import('./read-markdown.js').ReadStats} ReadStats
 *
 * @typedef {object} Scan
 * @property {Map<string, Entry>} byPath
 * @property {PageItem[]} items
 * @property {Map<string, PageItem[]>} byNativeId
 * @property {Map<PageItem, string | null>} fingerprints  content fingerprint of each listed item (fingerprints.js)
 * @property {Map<string, Map<string, Origin>>} handles  media handle → (native ID → where the page references it)
 * @property {Map<string, Promise<{ bytes: Uint8Array, revision: string | null }>>} media  downloads of this scan
 * @property {Map<string, import('./readers/doc-page.js').DocMedia>} docMedia  images of the documents read in this
 *   scan (handle → bytes), served by readMedia unchanged
 * @property {boolean} listedScope  only the scope's documents were listed, by file ID (ScanHandle.listed 'scope')
 */

const BATCH = 200;
const MAX_WARNINGS = 20;

/**
 * Lists the whole tree below the root folder (tree.js; warm with the folders the last scan
 * reached) and reads every Markdown file once: from the item cache when this listing shows exactly
 * the cached content (cache.js), else downloaded. Throws SourceFailure for access problems,
 * ambiguous names, exhausted limits (never an empty scan).
 * @param {Session} session
 * @param {OperationContext} op
 */
async function indexTree(session, op) {
  const { sourceId, drive, cache, safe } = session;
  const root = await rootFolder(session, op);
  const known = cache === null ? null : await cache.folders(root.id);
  const { leaks, shownPath, shownMeta } = safe;
  const readDocs = session.settings.docs === 'read';
  const context = { drive, leaks, shownPath, shownMeta, mediaTypes: MEDIA_TYPES, readDocs };
  const tree = await listTree(context, op, root, known);
  const { byPath, warnings } = tree;
  const log = safe.logTo(op.logger);
  for (const line of warnings.slice(0, MAX_WARNINGS)) log.warn(`google-drive-markdown ${sourceId}: ${line}`);
  if (warnings.length > MAX_WARNINGS) {
    log.warn(`google-drive-markdown ${sourceId}: ${warnings.length - MAX_WARNINGS} more skipped item(s) not listed`);
  }

  // Every Markdown file is read now (its front-matter id is its identity), at most once per scan.
  const pages = [...byPath.values()].filter((e) => e.kind === 'page');
  /** @type {PageItem[]} */
  const items = new Array(pages.length);
  let cursor = 0;
  const digestOf = cache === null || pages.length === 0 ? null : await cache.digester();
  /** @type {ReadStats} */
  const stats = { reused: 0, digestOf, checks: { full: 0, incremental: 0, unchanged: 0 } };
  const worker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const entry = pages[index];
      if (!entry) return;
      items[index] = await readMarkdown(session, op, entry, index, stats);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DOWNLOADS_AT_ONCE, pages.length) }, worker));
  await cache?.saveFolders(root.id, tree.folders);
  // Documents are read by readPage (their Drive version is their revision); claimants of one page path are errors.
  const docs = [...byPath.values()].filter((e) => e.kind === 'doc');
  items.push(...docs.map((entry, index) => docItem(session, entry, pages.length + index)));
  items.push(...collidedItems(session, tree.collisions));
  const images = [...byPath.values()].filter((e) => e.kind === 'image').length;
  const skipped = `${tree.hidden} hidden item(s) skipped, ${warnings.length} other item(s) skipped`;
  const reading = `${stats.reused} Markdown file(s) unchanged from the cache; ${tree.mode} listing of ${tree.folders.length} folder(s)`;
  const { full, incremental, unchanged } = stats.checks;
  const checks =
    cache === null
      ? ''
      : `; credential checks: ${full} full, ${incremental} of new secrets only, ${unchanged} already covered`;
  const documents = readDocs
    ? `, ${docs.length} Google Docs document(s), ${tree.collisions.size} path collision(s)`
    : '';
  const counts = `${pages.length} Markdown file(s)${documents}, ${images} image(s), ${skipped}`;
  log.info(`google-drive-markdown ${sourceId}: ${session.target}: ${counts}; ${reading}${checks}`);
  return { byPath, items };
}

/**
 * A new scan. An items scope of Google Docs documents (file-ID identity) is listed by ID alone
 * (doc-scope.js); otherwise the whole tree is indexed and listed COMPLETELY, also for an items scope
 * (the engine then knows every item, as without a scope). Texts of a SourceFailure are redacted (the
 * engine keeps its documented code and retryAfterMs).
 * @param {Session} session
 * @param {Parameters<SourceSession['beginScan']>[0]} scope
 * @param {OperationContext} op
 * @returns {Promise<{ scanId: string, scan: Scan }>}
 */
export async function discover(session, scope, op) {
  const redacted = (/** @type {unknown} */ error) => {
    throw session.safe.redactedFailure(error);
  };
  const byId = scope.kind === 'items' ? await listedById(session, scope.nativeIds, op).catch(redacted) : null;
  const { byPath, items: pages } = byId ?? (await indexTree(session, op).catch(redacted));
  const wanted = byId === null ? null : new Set(scope.kind === 'items' ? scope.nativeIds : []);
  /** @type {Map<string, PageItem[]>} */
  const byNativeId = new Map();
  for (const page of pages) {
    if (!wanted || wanted.has(page.nativeId)) {
      byNativeId.set(page.nativeId, [...(byNativeId.get(page.nativeId) ?? []), page]);
    }
  }
  // One listed item per native ID; two files with one id are a readPage error (CONTENT_ID_DUPLICATE).
  const all = [...byNativeId.values()].map((list) => list[0]).filter((item) => item !== undefined);
  // One more than the item budget: the engine sees it exceeded, never a silently truncated discovery.
  const items = wanted === null && all.length > op.limits.maxItems ? all.slice(0, op.limits.maxItems + 1) : all;
  // Content fingerprints (incremental sync): an unchanged one lets the engine keep the item without reading it.
  /** @param {PageItem} item */
  const fingerprintOf = (item) => {
    const sameId = byNativeId.get(item.nativeId)?.length ?? 0;
    return item.doc ? docFingerprint(item, sameId, op.limits) : itemFingerprint(item, sameId, byPath, op.limits);
  };
  /** @type {Map<PageItem, string | null>} */
  const fingerprints = new Map(items.map((item) => [item, fingerprintOf(item)]));
  const scanId = `gdm_${randomBytes(8).toString('hex')}`;
  const media = new Map();
  const listedScope = byId !== null;
  const docMedia = new Map();
  return {
    scanId,
    scan: { byPath, items, byNativeId, handles: new Map(), media, docMedia, fingerprints, listedScope },
  };
}

/**
 * One page of a scan's item descriptors (listItems), from `cursor` (null: the first).
 * @param {Scan} scan
 * @param {string | null} cursor
 */
export function listedItems(scan, cursor) {
  const start = cursor === null ? 0 : /^\d{1,9}$/.test(cursor) ? Number(cursor) : -1;
  if (start < 0 || start > scan.items.length) throw errors.invalidCursor();
  const slice = scan.items.slice(start, start + BATCH);
  const end = start + slice.length;
  const complete = end >= scan.items.length;
  // The document path (ItemDescriptor.path) only for a native ID that names one file: two files with one id stay
  // a readPage error (CONTENT_ID_DUPLICATE) the engine can never drop by a path mapping of the first one.
  /** @param {PageItem} item */
  const one = (item) => scan.byNativeId.get(item.nativeId)?.length === 1 && item.path.length <= MAX_PATH;
  /** @param {PageItem} item */
  const shown = (item) =>
    item.file === '' ? {} : { title: item.file.slice(0, 500), ...(one(item) ? { path: item.path } : {}) };
  /** Display only (the pending view): when and by whom the file was last changed in Drive. @param {PageItem} item */
  const edited = (item) => {
    const entry = item.path === '' ? undefined : scan.byPath.get(item.path);
    if (!entry) return {};
    return {
      ...(entry.modifiedTime ? { modifiedAt: entry.modifiedTime } : {}),
      ...(entry.modifiedBy ? { modifiedBy: { name: entry.modifiedBy } } : {}),
    };
  };
  /** @param {PageItem} item */
  const listed = (item) => ({
    nativeId: item.nativeId,
    revision: item.revision,
    ...shown(item),
    fingerprint: scan.fingerprints.get(item) ?? null,
    ...edited(item),
  });
  return { items: slice.map(listed), next: complete ? null : String(end), complete };
}
