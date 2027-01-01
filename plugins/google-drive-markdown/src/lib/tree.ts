// Listing the folder tree of a google-drive-markdown source: one files.list query per tree level for all
// folders of that level together, every page followed, an incomplete search refused. Details below.

/*
 * Listing the folder tree of a google-drive-markdown source: one files.list
 * query per tree level for all folders of that level together
 * (`trashed = false and ('a' in parents or 'b' in parents …)`), split by URL
 * size (drive.js parentBatches) and again, in halves, when Google refuses a
 * query; every page followed (pageSize 1000, nextPageToken), an incomplete
 * search refused (drive.js).
 *
 * Warm listing: with the folder IDs the previous scan reached (the item
 * cache, cache.ts), the first query asks for the children of all of them and
 * the root together. Nothing of it is trusted beyond that fresh answer: the
 * tree is walked again from the freshly listed root, level by level, so a
 * folder moved out of the tree or deleted is never reached and the rows
 * listed under it are dropped; a folder reached for the first time (new or
 * moved in) is listed then, by level. A warm query Google refuses or answers
 * with 404 (a known folder is gone) falls back to the cold listing from the
 * root; an access failure fails the scan as before.
 *
 * Every per-item rule of the connector is applied while walking (tree-walk.ts), per folder,
 * in the order Drive lists them: hidden names, secret-bearing names, unsafe
 * names, duplicate names, shortcuts, Google-native and other files, depth and
 * entry limits.
 */
import { parentBatches } from '@foliwake/google-docs/drive';
import { SourceFailure, checkOperation } from '@foliwake/google-docs/http';
import type { OperationContext } from 'foliwake/plugin-api';

import { MAX_ENTRIES, type Entry, type Row, type TableFiles, type TreeContext } from './tree-entry.js';
import { walkFolder, type Duplicate, type Folder, type WalkState } from './tree-walk.js';

export { MAX_ENTRIES, docPath, entryOf, extensionOf, safeName } from './tree-entry.js';
export type { Entry, EntryKind, TableFiles, TreeContext } from './tree-entry.js';

export type TreeListing = {
  byPath: Map<string, Entry>;
  collectionDocuments?: Map<string, Entry>;
  /** skipped items, already safe to show */
  warnings: string[];
  /** hidden items skipped */
  hidden: number;
  /** IDs of every folder reached, the root first (the next scan's warm query) */
  folders: string[];
  mode: 'cold' | 'warm' | 'warm-fallback';
  /**
   * page paths a document shares with a Markdown file or another document (`docs: read`): every
   * claimant, the first listed first; none of them is in `byPath`
   */
  collisions: Map<string, Entry[]>;
  /** The requested Google Sheets by path (`sheetPaths`): the first ID, and how many share the path */
  sheets: Map<string, { id: string; count: number }>;
  /** The requested table files by path (`tableFilePaths`): the first one listed, and how many share the path */
  tableFiles: TableFiles;
  /** The ID of the folder listed as the root of the tree */
  root: string;
};

/**
 * The fields of every listed child; `parents` tells the folders of one query apart. `modifiedTime` and
 * the last editor's display name (never the e-mail address or photo) come with the same request; they
 * are shown in the pending view only (ItemDescriptor.modifiedAt / modifiedBy), never cached or logged.
 */
export const CHILD_FIELDS =
  'id,name,mimeType,parents,md5Checksum,sha256Checksum,headRevisionId,size,trashed,modifiedTime,' +
  'lastModifyingUser(displayName)';
/** The fields when Google Docs documents are read: also each file's Drive `version` (a document's revision). */
export const CHILD_FIELDS_WITH_VERSION = `${CHILD_FIELDS},version`;
const PAGE_SIZE = 1000; // Drive's maximum for files.list

type Children = Map<string, Row[]>;

/** Refuses a tree with equal names in one folder, naming each with every copy (file ID and modified time). */
function refuseDuplicates(duplicates: Duplicate[]) {
  if (duplicates.length === 0) return;
  // Each name with every copy (its file ID and modified time), so the author can tell which one to remove.
  const named = duplicates.slice(0, 5).map((d) => `${d.shown} (${d.copies.join('; ')})`);
  const list = `${named.join(', ')}${duplicates.length > 5 ? ` and ${duplicates.length - 5} more` : ''}`;
  throw new SourceFailure(
    'SOURCE_UNSUPPORTED',
    `Drive holds more than one item with the same name in one folder: ${list}; the content is ambiguous`,
    {
      fix:
        'Rename or delete the extra copies in Google Drive ' +
        '(Drive allows equal names; a file system, and Foliwake, do not). ' +
        'Drive for desktop may show them as "name (1).md".',
    },
  );
}

/**
 * Lists the whole tree below `root`. `known`: folder IDs a previous scan reached (warm listing), or null.
 * Throws SourceFailure for access problems, ambiguous names and exhausted limits (never a partial tree).
 */
export async function listTree(
  ctx: TreeContext,
  op: OperationContext,
  root: { id: string; driveId: string | null },
  known: readonly string[] | null,
): Promise<TreeListing> {
  /** folder ID → its children, as listed in this scan */
  const listed: Children = new Map();
  let mode: TreeListing['mode'] = 'cold';
  // Warm listing: the folders the previous scan reached, in one pass (awaited here, as the cold walk is).
  if (known !== null && known.length > 0) {
    try {
      await listChildrenOf(ctx, op, [root.id, ...known.filter((id) => id !== root.id)], root.driveId, listed);
      mode = 'warm';
    } catch (error) {
      if (!(error instanceof SourceFailure && ('queryRejected' in error || 'notFound' in error))) throw error;
      listed.clear();
      mode = 'warm-fallback';
    }
  }
  const state: WalkState = {
    byPath: new Map(),
    warnings: [],
    duplicates: [],
    counts: { hidden: 0 },
    collisions: new Map(),
    sheets: new Map(),
    tableFiles: new Map(),
  };
  const folders: string[] = [];
  let level: Folder[] = [{ id: root.id, rel: '', depth: 0 }];
  while (level.length > 0) {
    checkOperation(op);
    const unlisted = level.filter((f) => !listed.has(f.id)).map((f) => f.id);
    await listChildrenOf(ctx, op, unlisted, root.driveId, listed);
    const next: Folder[] = [];
    for (const folder of level) {
      folders.push(folder.id);
      for (const child of walkFolder(ctx, folder, listed.get(folder.id) ?? [], state)) {
        next.push(child);
      }
    }
    level = next;
  }
  refuseDuplicates(state.duplicates);
  const { byPath, warnings, collisions } = state;
  for (const path of collisions.keys()) {
    byPath.delete(path);
  }
  const { sheets, tableFiles } = state;
  const hidden = state.counts.hidden;
  return {
    byPath,
    warnings,
    hidden,
    folders,
    mode,
    collisions,
    sheets,
    tableFiles,
    root: root.id,
    ...(state.collectionDocuments ? { collectionDocuments: state.collectionDocuments } : {}),
  };
}

/** Adds the non-trashed files of one listed page to the children of their parents in `found`. */
function collectChildren(files: Row[], found: Children) {
  for (const file of files) {
    if (file.trashed === true) continue;
    for (const parent of Array.isArray(file.parents) ? new Set(file.parents) : []) {
      const children = found.get(parent);
      if (!children) continue;
      children.push(file);
      if (children.length > MAX_ENTRIES) {
        throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `a folder holds more than ${MAX_ENTRIES} items`, {
          fix: 'Split the folder.',
        });
      }
    }
  }
}

/**
 * The children of `folderIds` into `listed` (every ID gets an entry, empty when it has none):
 * batched queries, every page; a query Google refuses is split in halves, a single folder's refusal thrown.
 */
async function listChildrenOf(
  ctx: TreeContext,
  op: OperationContext,
  folderIds: readonly string[],
  driveId: string | null,
  listed: Children,
) {
  const options = { fields: ctx.readDocs ? CHILD_FIELDS_WITH_VERSION : CHILD_FIELDS, pageSize: PAGE_SIZE };
  const listBatch = async (batch: string[]): Promise<void> => {
    const found: Children = new Map(batch.map((id) => [id, []]));
    let pageToken: string | null = null;
    try {
      do {
        checkOperation(op);
        const page = await ctx.drive.listParents(op, batch, driveId, pageToken, options);
        collectChildren(page.files, found);
        pageToken = page.next;
      } while (pageToken !== null);
    } catch (error) {
      if (!(error instanceof SourceFailure && 'queryRejected' in error) || batch.length === 1) throw error;
      const half = Math.ceil(batch.length / 2);
      await listBatch(batch.slice(0, half));
      await listBatch(batch.slice(half));
      return;
    }
    for (const [id, children] of found) {
      listed.set(id, children);
    }
  };
  for (const batch of parentBatches(folderIds, driveId, options)) {
    await listBatch(batch);
  }
}
