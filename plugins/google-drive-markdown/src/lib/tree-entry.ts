// The entries of a google-drive-markdown folder listing (tree.ts): what one listed Drive row is for the
// connector (its kind, page path, revision and display-only metadata), and the name rules every row is
// checked against. Pure: no Drive request here.
import { DOC_MIME, FOLDER_MIME, GOOGLE_APPS_PREFIX, SHORTCUT_MIME } from '@foliwake/google-docs/drive';
import { SHEET_MIME } from '@foliwake/google-docs/sheets';
import type { OperationContext } from 'foliwake/plugin-api';

import { listedFields } from './settle.js';

export type EntryKind = 'folder' | 'page' | 'doc' | 'image' | 'shortcut' | 'sheet' | 'table' | 'native' | 'other';

/** One listed Drive item of the tree. */
export type Entry = {
  id: string;
  /** Path relative to the configured folder (or subfolder). */
  path: string;
  kind: EntryKind;
  mimeType: string;
  md5: string | null;
  /** Drive's sha256Checksum (absent: null; such an image is read in every sync) */
  sha256: string | null;
  size: number | null;
  /** Drive's headRevisionId (null when not listed) */
  headRevision: string | null;
  /** `md5:<md5Checksum>`; null when Drive gave no checksum (such a file is refused) */
  revision: string | null;
  /** its name contains a credential value of this source (never shown, refused) */
  secretName: boolean;
  /** Drive's modifiedTime (display only) */
  modifiedTime: string | null;
  /** the last editor's display name (display only; null when absent or carrying a secret) */
  modifiedBy: string | null;
  /** a Google Docs document's Drive `version` (kind doc only; null when not listed) */
  version?: string | null;
  /** a Google Docs document's folder-relative path with its own name (kind doc only) */
  shown?: string;
};

/** One Drive row as files.list gives it. */
export type Row = Record<string, any>;

type ListParents = (
  op: OperationContext,
  ids: readonly string[],
  driveId: string | null,
  token: string | null,
  options: { fields: string; pageSize: number },
) => Promise<{ files: Row[]; next: string | null }>;

export type TreeContext = {
  drive: { listParents: ListParents };
  /** whether a text carries a secret of this source */
  leaks: (text: string) => boolean;
  shownPath: (relative: string, id?: string | null) => string;
  shownMeta: (value: unknown) => string;
  /** the image extensions read */
  mediaTypes: Readonly<Record<string, string>>;
  /** `docs: read`: Google Docs documents are pages (kind doc), named `<name>.md` */
  readDocs?: boolean;
  collectionDocumentRoot?: (path: string) => string | null;
  /** the Sheet paths collections name (SessionContext `tables`): Google Sheets are tables (kind sheet), never pages */
  sheetPaths?: ReadonlySet<string>;
  /** the table file paths collections name (SessionContext `tableFiles`): regular files there are kind table */
  tableFilePaths?: ReadonlySet<string>;
};

/** The requested table files by path (kind table): the first one listed, and how many share the path. */
export type TableFiles = Map<string, { entry: Entry; count: number }>;

/** At most this many items in one folder and in the whole tree. */
export const MAX_ENTRIES = 50_000;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The extension of a Drive file name, lower case ('' without one). */
export const extensionOf = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
};

/** A Drive name usable as one path segment: no '/', backslash or control characters, not '.' or '..'. */
export const safeName = (name: string) =>
  name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !CONTROL.test(name);

/**
 * What a listed row at `rel` is: a regular file at a table file path that collections name is a table (never read
 * as anything else, and not reported as a skipped file); otherwise kindOf.
 */
export function kindAt(ctx: TreeContext, name: string, mimeType: string, rel: string): EntryKind {
  const kind = kindOf(ctx, name, mimeType);
  return kind === 'other' && ctx.tableFilePaths?.has(rel) === true ? 'table' : kind;
}

/** What a listed row is for this connector. */
export function kindOf(ctx: TreeContext, name: string, mimeType: string): EntryKind {
  if (mimeType === FOLDER_MIME) return 'folder';
  if (mimeType === SHORTCUT_MIME) return 'shortcut';
  if (mimeType === DOC_MIME && ctx.readDocs === true) return 'doc';
  if (mimeType === SHEET_MIME && (ctx.sheetPaths?.size ?? 0) > 0) return 'sheet';
  if (mimeType.startsWith(GOOGLE_APPS_PREFIX)) return 'native';
  if (name.endsWith('.md')) return 'page';
  if (Object.hasOwn(ctx.mediaTypes, extensionOf(name))) return 'image';
  return 'other';
}

/**
 * The page path of a Google Docs document: its name plus `.md` (a document "ru" is the page file "ru.md"),
 * without doubling a `.md` the name already has (a Markdown file opened in Google Docs keeps it).
 */
export function docPath(folderRel: string, name: string) {
  const stem = name.endsWith('.md') ? name.slice(0, -3) : name;
  return folderRel === '' ? `${stem}.md` : `${folderRel}/${stem}.md`;
}

/** The revision of a listed row: a document's Drive `version`, a file's md5Checksum. */
function revisionOf(kind: EntryKind, version: string | null, md5: string | null) {
  if (kind === 'doc') return version === null ? null : `version:${version}`;
  return md5 ? `md5:${md5}` : null;
}

/**
 * The entry of a listed row at `path`. A document's revision is its Drive `version` (a number that grows
 * with every change); a file's is its md5Checksum.
 */
export function entryOf(
  raw: Row,
  path: string,
  kind: EntryKind,
  secretName: boolean,
  leaks: (text: string) => boolean,
): Entry {
  const listed = listedFields(raw);
  const mimeType = typeof raw.mimeType === 'string' ? raw.mimeType : '';
  const version = typeof raw.version === 'string' && /^\d{1,30}$/.test(raw.version) ? raw.version : null;
  const revision = revisionOf(kind, version, listed.md5);
  const own = kind === 'doc' ? { version } : {};
  return { id: String(raw.id), path, kind, mimeType, ...listed, revision, secretName, ...editedBy(raw, leaks), ...own };
}

/**
 * Display-only metadata of a listed row: Drive's modifiedTime and the last editor's display name
 * (an untrusted string; the engine cuts and cleans it again). A name carrying a credential value is dropped.
 */
function editedBy(
  raw: Row,
  leaks: (text: string) => boolean,
): { modifiedTime: string | null; modifiedBy: string | null } {
  const time = typeof raw.modifiedTime === 'string' && raw.modifiedTime.length <= 40 ? raw.modifiedTime : null;
  const user = raw.lastModifyingUser;
  const name =
    user !== null && typeof user === 'object' && typeof user.displayName === 'string'
      ? user.displayName.slice(0, 1000)
      : null;
  return { modifiedTime: time, modifiedBy: name !== null && name.trim() !== '' && !leaks(name) ? name : null };
}
