// The connector's rules for the children of one listed folder (tree.ts listTree), applied per row in the
// order Drive lists them: hidden names, secret-bearing names, unsafe names, duplicate names, shortcuts,
// Google-native and other files, page paths two documents or files claim, depth and entry limits.
import { GOOGLE_APPS_PREFIX } from '@foliwake/google-docs/drive';
import { SourceFailure } from '@foliwake/google-docs/http';

import { MAX_ENTRIES, docPath, entryOf, kindAt, safeName } from './tree-entry.js';
import type { Entry, EntryKind, Row, TableFiles, TreeContext } from './tree-entry.js';

const MAX_DEPTH = 32;

export type Folder = { id: string; rel: string; depth: number };
export type Duplicate = { shown: string; copies: string[] };

/** What the walk of a whole tree collects. */
export type WalkState = {
  byPath: Map<string, Entry>;
  collectionDocuments?: Map<string, Entry>;
  /** Root of documents → why it cannot be read: told when it is listed, since other code than live may name it. */
  documentProblems?: Map<string, SourceFailure>;
  warnings: string[];
  duplicates: Duplicate[];
  counts: { hidden: number };
  collisions: Map<string, Entry[]>;
  /** The requested Google Sheets by folder-relative path (kind sheet): the first ID, and how many share the path */
  sheets: Map<string, { id: string; count: number }>;
  /** The requested table files by folder-relative path (kind table) */
  tableFiles: TableFiles;
};

/** One row of a folder, with its name and path as the rules read them. */
type RowView = { raw: Row; name: string; mimeType: string; rel: string; shown: string; kind: EntryKind };

/**
 * The connector's rules for the children of one folder: entries into `state.byPath`, skipped items
 * into `state.warnings`; returns the subfolders to walk next.
 */
export function walkFolder(ctx: TreeContext, folder: Folder, rows: Row[], state: WalkState): Folder[] {
  const subfolders: Folder[] = [];
  /** Every copy of a relevant name: its file ID and modified time (shown when the name is not unique). */
  const names = new Map<string, string[]>();
  for (const raw of rows) {
    const subfolder = walkRow(ctx, folder, raw, state, names);
    if (subfolder !== null) subfolders.push(subfolder);
  }
  return subfolders;
}

/** The rules for one row; the subfolder to walk next, or null. */
function walkRow(
  ctx: TreeContext,
  folder: Folder,
  raw: Row,
  state: WalkState,
  names: Map<string, string[]>,
): Folder | null {
  const { leaks, shownPath } = ctx;
  const name = typeof raw.name === 'string' ? raw.name : '';
  const mimeType = typeof raw.mimeType === 'string' ? raw.mimeType : '';
  const rel = folder.rel === '' ? name : `${folder.rel}/${name}`;
  const shown = shownPath(rel, typeof raw.id === 'string' ? raw.id : null);
  if (name.startsWith('.')) {
    state.counts.hidden += 1;
    return null;
  }
  const row: RowView = { raw, name, mimeType, rel, shown, kind: kindAt(ctx, name, mimeType, rel) };
  const root = ctx.collectionDocumentRoot?.(rel) ?? ctx.collectionDocumentRoot?.(docPath(folder.rel, name));
  if (root) return walkCollectionRow(ctx, folder, row, root, state, names);
  const relevant = row.kind === 'folder' || row.kind === 'page' || row.kind === 'doc' || row.kind === 'image';
  // The secret check runs on every form of the name (raw, escape-stripped, entity- and
  // percent-decoded, its key skeleton) BEFORE the name is used in any text; a matching name is
  // never printed. Parent folders with such names are never entered, so `folder.rel` is safe.
  const secretName = leaks(name);
  if (nameRefused(ctx, folder, row, relevant, secretName, state.warnings)) return null;
  if (relevant && isExtraCopy(row, leaks, names, state.duplicates)) return null;
  warnSkipped(ctx, row, state.warnings);
  const entry = entryOf(raw, row.kind === 'doc' ? docPath(folder.rel, name) : rel, row.kind, secretName, leaks);
  if (row.kind === 'sheet' && ctx.sheetPaths?.has(rel)) countSheet(state.sheets, rel, entry.id);
  if (row.kind === 'table') countTableFile(state.tableFiles, entry);
  if (row.kind === 'doc') entry.shown = rel;
  if (claimsTakenPath(state.byPath, state.collisions, entry)) return null;
  // A relevant entry wins over an irrelevant one of the same name (e.g. a Google Doc named like a file).
  if (state.byPath.has(entry.path) && !relevant) return null;
  addEntry(state.byPath, entry);
  return row.kind === 'folder' ? subfolderOf(folder, row) : null;
}

/** Keeps the first problem of a root; what is below the row is not walked. */
function refuseRoot(state: WalkState, root: string, failure: SourceFailure): null {
  const problems = (state.documentProblems ??= new Map<string, SourceFailure>());
  if (!problems.has(root)) problems.set(root, failure);
  return null;
}

/** Equal names in one folder, each with every copy (file ID and modified time), so the author can tell which to remove. */
export function duplicatesFailure(duplicates: Duplicate[]): SourceFailure {
  const named = duplicates.slice(0, 5).map((d) => `${d.shown} (${d.copies.join('; ')})`);
  const list = `${named.join(', ')}${duplicates.length > 5 ? ` and ${duplicates.length - 5} more` : ''}`;
  return new SourceFailure(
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

function walkCollectionRow(
  ctx: TreeContext,
  folder: Folder,
  row: RowView,
  root: string,
  state: WalkState,
  names: Map<string, string[]>,
) {
  const { rel, name, kind, raw } = row;
  const file = kind === 'doc' ? docPath(folder.rel, name) : rel;
  const refuse = (code: string, message: string) => refuseRoot(state, root, new SourceFailure(code, message));
  if (ctx.leaks(name) || ctx.leaks(String(raw.id))) {
    return refuse('SOURCE_INVALID_OUTPUT', 'a collection document name contains a credential value');
  }
  if (!safeName(name) || (file !== root && !file.startsWith(`${root}/`))) {
    return refuse('SOURCE_UNSUPPORTED', 'a collection document path must match the declared root exactly');
  }
  const copies: Duplicate[] = [];
  const isExtra = isExtraCopy(row, ctx.leaks, names, copies);
  if (isExtra) return copies.length === 0 ? null : refuseRoot(state, root, duplicatesFailure(copies));
  const entries = (state.collectionDocuments ??= new Map());
  if (entries.has(file)) return refuse('SOURCE_UNSUPPORTED', `${row.shown}: ambiguous collection document path`);
  addEntry(entries, entryOf(raw, file, kind, false, ctx.leaks));
  return kind === 'folder' ? subfolderOf(folder, row) : null;
}

const SECRET_NAME = 'its name contains a credential value of this source (rename it and rotate the credential)';

/**
 * Whether a row's name refuses it: a name with a credential value (only a safe Markdown file name is
 * kept, as a page error) or a name that is no path segment. The warning names neither.
 */
function nameRefused(
  ctx: TreeContext,
  folder: Folder,
  row: RowView,
  relevant: boolean,
  secretName: boolean,
  warnings: string[],
) {
  if (secretName && (row.kind !== 'page' || !safeName(row.name))) {
    const where = folder.rel === '' ? 'the folder' : ctx.shownPath(folder.rel);
    warnings.push(`an item in ${where} is skipped: ${SECRET_NAME}`);
    return true;
  }
  if (safeName(row.name)) return false;
  if (relevant) {
    warnings.push(`${JSON.stringify(row.shown)} is skipped: its name contains "/", a backslash or control characters`);
  }
  return true;
}

/**
 * Records a copy of a relevant name; true when another item of this folder already has it (the name is
 * then a duplicate of the scan, reported with every copy).
 */
function isExtraCopy(
  row: RowView,
  leaks: (text: string) => boolean,
  names: Map<string, string[]>,
  duplicates: Duplicate[],
) {
  // A document "ru.md" (a Markdown file opened in Google Docs) is not a second copy of the file
  // "ru.md": both claim one page path, which is a page error of both (collisions), not of the scan.
  const key = row.kind === 'doc' ? `doc:${row.name}` : row.name;
  const copies = names.get(key) ?? [];
  names.set(key, copies);
  const modified = typeof row.raw.modifiedTime === 'string' ? row.raw.modifiedTime : 'at an unknown time';
  copies.push(`file id ${leaks(String(row.raw.id)) ? '(withheld)' : String(row.raw.id)}, modified ${modified}`);
  if (copies.length === 2) duplicates.push({ shown: row.shown, copies });
  return copies.length > 1;
}

/** The warning of a row that is listed but not read: a shortcut, a Google-native or another file. */
function warnSkipped(ctx: TreeContext, row: RowView, warnings: string[]) {
  const { kind, mimeType, shown } = row;
  if (kind === 'shortcut') warnings.push(`${shown} is a Drive shortcut; shortcuts are not followed`);
  else if (kind === 'native') {
    const docs = mimeType.endsWith('.document') ? ' (Google Docs documents are read by a google-docs source)' : '';
    const type = ctx.shownMeta(mimeType.slice(GOOGLE_APPS_PREFIX.length));
    warnings.push(`${shown} is a Google-native file (${type}), not a Markdown file or image; it is skipped${docs}`);
  } else if (kind === 'other') {
    const images = Object.keys(ctx.mediaTypes).join(', ');
    warnings.push(`${shown} is skipped: only .md files and ${images} images are read`);
  }
}

/** Adds an entry to the tree; a tree over MAX_ENTRIES items is refused. */
function addEntry(byPath: Map<string, Entry>, entry: Entry) {
  byPath.set(entry.path, entry);
  if (byPath.size > MAX_ENTRIES) {
    throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `the folder tree holds more than ${MAX_ENTRIES} items`, {
      fix: 'Use a subfolder or split the folder.',
    });
  }
}

/** The subfolder a folder row opens; deeper than MAX_DEPTH is refused. */
function subfolderOf(folder: Folder, row: RowView): Folder {
  if (folder.depth + 1 > MAX_DEPTH) {
    throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `${row.shown} is nested deeper than ${MAX_DEPTH} folders`, {
      fix: 'Flatten the folder structure.',
    });
  }
  return { id: String(row.raw.id), rel: row.rel, depth: folder.depth + 1 };
}

/**
 * Whether `entry` claims a page path a document or Markdown file already claims, when one of them is a
 * document: then every claimant is recorded in `collisions` (none is read; each is a page error).
 */
function claimsTakenPath(byPath: Map<string, Entry>, collisions: Map<string, Entry[]>, entry: Entry) {
  const claimants = collisions.get(entry.path);
  if (claimants) {
    if (entry.kind === 'doc' || entry.kind === 'page') claimants.push(entry);
    return true;
  }
  const existing = byPath.get(entry.path);
  const pages =
    existing &&
    (existing.kind === 'page' || existing.kind === 'doc') &&
    (entry.kind === 'page' || entry.kind === 'doc');
  if (!existing || !pages || (existing.kind !== 'doc' && entry.kind !== 'doc')) return false;
  collisions.set(entry.path, [existing, entry]);
  return true;
}

/** Counts one more Sheet at `path`, keeping the first one's ID (only requested paths are counted). */
function countSheet(sheets: WalkState['sheets'], path: string, id: string): void {
  const known = sheets.get(path);
  sheets.set(path, known ? { ...known, count: known.count + 1 } : { id, count: 1 });
}

/** Counts one more table file at its path, keeping the first one listed (only requested paths are tables). */
function countTableFile(tableFiles: TableFiles, entry: Entry): void {
  const known = tableFiles.get(entry.path);
  tableFiles.set(entry.path, known ? { ...known, count: known.count + 1 } : { entry, count: 1 });
}
