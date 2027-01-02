// Discovery of a google-drive-markdown scan: the whole tree below the root
// folder is listed (tree.ts), every Markdown file read once (read-markdown.ts),
// and the pages grouped by native ID into the scan the engine lists
// (listItems: item descriptors with content fingerprints, fingerprints.ts).
import { randomBytes } from 'node:crypto';

import type { ItemBatch, ItemDescriptor, OperationContext, Origin, SourceSession } from 'foliwake/plugin-api';

import { rootFolder } from './drive-api.js';
import * as errors from './errors.js';
import { itemFingerprint } from './fingerprints.js';
import { DOWNLOADS_AT_ONCE, MAX_PATH, MEDIA_TYPES } from './policy.js';
import { readMarkdown, type PageItem, type ReadStats } from './read-markdown.js';
import { collidedItems, docFingerprint, docItem } from './readers/doc-items.js';
import type { DocMedia } from './readers/doc-page.js';
import { listedById } from './readers/doc-scope.js';
import type { Session } from './session.js';
import { listTree, type Entry, type TableFiles, type TreeListing } from './tree.js';

export type Scan = {
  byPath: Map<string, Entry>;
  collectionDocuments?: Map<string, Entry>;
  documentProblems?: TreeListing['documentProblems'];
  items: PageItem[];
  byNativeId: Map<string, PageItem[]>;
  /** content fingerprint of each listed item (fingerprints.ts) */
  fingerprints: Map<PageItem, string | null>;
  /** media handle → (native ID → where the page references it) */
  handles: Map<string, Map<string, Origin>>;
  /** downloads of this scan */
  media: Map<string, Promise<{ bytes: Uint8Array; revision: string | null }>>;
  /** images of the documents read in this scan (handle → bytes), served by readMedia unchanged */
  docMedia: Map<string, DocMedia>;
  /** only the scope's documents were listed, by file ID (ScanHandle.listed 'scope') */
  listedScope: boolean;
  /** The requested Google Sheets by path (a full listing of a session that reads Sheets; else empty) */
  sheets: Map<string, { id: string; count: number }>;
  /** The requested table files by path (a full listing of a session that reads table files; else empty) */
  tableFiles: TableFiles;
  /** The root folder's ID of a full listing (null: a listing by ID) */
  root: string | null;
};

const BATCH = 200;
const MAX_WARNINGS = 20;

type Log = { info(m: string): void; warn(m: string): void };

/** Logs the skipped items of a listing: at most MAX_WARNINGS lines, then how many more. */
function logSkipped(log: Log, sourceId: string, warnings: string[]) {
  for (const line of warnings.slice(0, MAX_WARNINGS)) {
    log.warn(`google-drive-markdown ${sourceId}: ${line}`);
  }
  if (warnings.length > MAX_WARNINGS) {
    log.warn(`google-drive-markdown ${sourceId}: ${warnings.length - MAX_WARNINGS} more skipped item(s) not listed`);
  }
}

/**
 * Starts reading every listed Markdown file once, DOWNLOADS_AT_ONCE at a time, in listing order: the items
 * (filled as they are read) and the one promise the caller awaits (no extra turn, as before).
 */
function startReadingPages(session: Session, op: OperationContext, pages: Entry[], stats: ReadStats) {
  const items: PageItem[] = new Array(pages.length);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      const entry = pages[index];
      if (!entry) return;
      items[index] = await readMarkdown(session, op, entry, index, stats);
    }
  };
  const done = Promise.all(Array.from({ length: Math.min(DOWNLOADS_AT_ONCE, pages.length) }, worker));
  return { items, done };
}

/** What one indexing read and skipped, for its summary log line. */
type IndexCounts = { pages: number; docs: number; images: number; stats: ReadStats };

/** The summary log line of one indexing. */
function summary(session: Session, tree: TreeListing, counted: IndexCounts) {
  const { pages, docs, images, stats } = counted;
  const readDocs = session.settings.docs === 'read';
  const skipped = `${tree.hidden} hidden item(s) skipped, ${tree.warnings.length} other item(s) skipped`;
  const reading =
    `${stats.reused} Markdown file(s) unchanged from the cache; ` +
    `${tree.mode} listing of ${tree.folders.length} folder(s)`;
  const { full, incremental, unchanged } = stats.checks;
  const checks =
    session.cache === null
      ? ''
      : `; credential checks: ${full} full, ${incremental} of new secrets only, ${unchanged} already covered`;
  const documents = readDocs ? `, ${docs} Google Docs document(s), ${tree.collisions.size} path collision(s)` : '';
  const counts = `${pages} Markdown file(s)${documents}, ${images} image(s), ${skipped}`;
  return `google-drive-markdown ${session.sourceId}: ${session.target}: ${counts}; ${reading}${checks}`;
}

/**
 * Lists the whole tree below the root folder (tree.ts; warm with the folders the last scan
 * reached) and reads every Markdown file once: from the item cache when this listing shows exactly
 * the cached content (cache.ts), else downloaded. Throws SourceFailure for access problems,
 * ambiguous names, exhausted limits (never an empty scan).
 */
async function indexTree(session: Session, op: OperationContext) {
  const { sourceId, drive, cache, safe } = session;
  const root = await rootFolder(session, op);
  const known = cache === null ? null : await cache.folders(root.id);
  const { leaks, shownPath, shownMeta } = safe;
  const readDocs = session.settings.docs === 'read';
  const { sheetPaths, tableFilePaths } = session;
  const context = {
    drive,
    leaks,
    shownPath,
    shownMeta,
    mediaTypes: MEDIA_TYPES,
    readDocs,
    sheetPaths,
    tableFilePaths,
    ...(session.collectionDocumentRoot ? { collectionDocumentRoot: session.collectionDocumentRoot } : {}),
  };
  const tree = await listTree(context, op, root, known);
  const { byPath } = tree;
  const log = safe.logTo(op.logger);
  logSkipped(log, sourceId, tree.warnings);

  // Every Markdown file is read now (its front-matter id is its identity), at most once per scan.
  const pages = [...byPath.values()].filter((e) => e.kind === 'page');
  const digestOf = cache === null || pages.length === 0 ? null : await cache.digester();
  const stats: ReadStats = { reused: 0, digestOf, checks: { full: 0, incremental: 0, unchanged: 0 } };
  const reading = startReadingPages(session, op, pages, stats);
  await reading.done;
  const { items } = reading;
  await cache?.saveFolders(root.id, tree.folders);
  // Documents are read by readPage (their Drive version is their revision); claimants of one page path are errors.
  const docs = [...byPath.values()].filter((e) => e.kind === 'doc');
  items.push(...docs.map((entry, index) => docItem(session, entry, pages.length + index)));
  items.push(...collidedItems(session, tree.collisions));
  const images = [...byPath.values()].filter((e) => e.kind === 'image').length;
  log.info(summary(session, tree, { pages: pages.length, docs: docs.length, images, stats }));
  return {
    byPath,
    items,
    sheets: tree.sheets,
    tableFiles: tree.tableFiles,
    root: tree.root as string | null,
    ...(tree.documentProblems ? { documentProblems: tree.documentProblems } : {}),
    ...(tree.collectionDocuments ? { collectionDocuments: tree.collectionDocuments } : {}),
  };
}

/** The pages of a scan by native ID; with an items scope listed by ID, only the wanted ones. */
function groupByNativeId(pages: PageItem[], wanted: Set<string> | null) {
  const byNativeId = new Map<string, PageItem[]>();
  for (const page of pages) {
    if (!wanted || wanted.has(page.nativeId)) {
      byNativeId.set(page.nativeId, [...(byNativeId.get(page.nativeId) ?? []), page]);
    }
  }
  return byNativeId;
}

/**
 * A new scan. An items scope of Google Docs documents (file-ID identity) is listed by ID alone
 * (doc-scope.ts); otherwise the whole tree is indexed and listed COMPLETELY, also for an items scope
 * (the engine then knows every item, as without a scope). Texts of a SourceFailure are redacted (the
 * engine keeps its documented code and retryAfterMs).
 */
export async function discover(
  session: Session,
  scope: Parameters<SourceSession['beginScan']>[0],
  op: OperationContext,
): Promise<{ scanId: string; scan: Scan }> {
  const redacted = (error: unknown): never => {
    throw session.safe.redactedFailure(error);
  };
  const byId = scope.kind === 'items' ? await listedById(session, scope.nativeIds, op).catch(redacted) : null;
  const none = { collectionDocuments: undefined, documentProblems: undefined };
  const indexed = byId === null ? await indexTree(session, op).catch(redacted) : { ...byId, ...none };
  const { byPath, items: pages, sheets, tableFiles, root } = indexed;
  const { collectionDocuments, documentProblems } = indexed;
  const collection = {
    ...(collectionDocuments ? { collectionDocuments } : {}),
    ...(documentProblems ? { documentProblems } : {}),
  };
  const wanted = byId === null ? null : new Set(scope.kind === 'items' ? scope.nativeIds : []);
  const byNativeId = groupByNativeId(pages, wanted);
  // One listed item per native ID; two files with one id are a readPage error (CONTENT_ID_DUPLICATE).
  const all = [...byNativeId.values()].map((list) => list[0]).filter((item) => item !== undefined);
  // One more than the item budget: the engine sees it exceeded, never a silently truncated discovery.
  const items = wanted === null && all.length > op.limits.maxItems ? all.slice(0, op.limits.maxItems + 1) : all;
  // Content fingerprints (incremental sync): an unchanged one lets the engine keep the item without reading it.
  const fingerprintOf = (item: PageItem) => {
    const sameId = byNativeId.get(item.nativeId)?.length ?? 0;
    return item.doc ? docFingerprint(item, sameId, op.limits) : itemFingerprint(item, sameId, byPath, op.limits);
  };
  const fingerprints = new Map<PageItem, string | null>(items.map((item) => [item, fingerprintOf(item)]));
  const scanId = `gdm_${randomBytes(8).toString('hex')}`;
  const media = new Map();
  const listedScope = byId !== null;
  const docMedia = new Map();
  const listing = { sheets, tableFiles, root };
  return {
    scanId,
    scan: {
      byPath,
      items,
      byNativeId,
      handles: new Map(),
      media,
      docMedia,
      fingerprints,
      listedScope,
      ...listing,
      ...collection,
    },
  };
}

/** The title and, for a native ID that names one file, the document path of a listed item. */
function shownOf(scan: Scan, item: PageItem) {
  // The document path (ItemDescriptor.path) only for a native ID that names one file: two files with one id stay
  // a readPage error (CONTENT_ID_DUPLICATE) the engine can never drop by a path mapping of the first one.
  const one = scan.byNativeId.get(item.nativeId)?.length === 1 && item.path.length <= MAX_PATH;
  return item.file === '' ? {} : { title: item.file.slice(0, 500), ...(one ? { path: item.path } : {}) };
}

/** Display only (the pending view): when and by whom the file was last changed in Drive. */
function editedOf(scan: Scan, item: PageItem) {
  const entry = item.path === '' ? undefined : scan.byPath.get(item.path);
  if (!entry) return {};
  return {
    ...(entry.modifiedTime ? { modifiedAt: entry.modifiedTime } : {}),
    ...(entry.modifiedBy ? { modifiedBy: { name: entry.modifiedBy } } : {}),
  };
}

/** One page of a scan's item descriptors (listItems), from `cursor` (null: the first). */
export function listedItems(scan: Scan, cursor: string | null): ItemBatch {
  const start = cursor === null ? 0 : /^\d{1,9}$/.test(cursor) ? Number(cursor) : -1;
  if (start < 0 || start > scan.items.length) throw errors.invalidCursor();
  const slice = scan.items.slice(start, start + BATCH);
  const end = start + slice.length;
  const complete = end >= scan.items.length;
  const listed = (item: PageItem): ItemDescriptor => ({
    nativeId: item.nativeId,
    revision: item.revision,
    ...shownOf(scan, item),
    fingerprint: scan.fingerprints.get(item) ?? null,
    ...editedOf(scan, item),
  });
  return { items: slice.map(listed), next: complete ? null : String(end), complete };
}
