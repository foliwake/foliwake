// Listing the folder tree of a google-drive-markdown source: one files.list
// query per tree level for all folders of that level together
// (`trashed = false and ('a' in parents or 'b' in parents …)`), split by URL
// size (drive.js parentBatches) and again, in halves, when Google refuses a
// query; every page followed (pageSize 1000, nextPageToken), an incomplete
// search refused (drive.js).
//
// Warm listing: with the folder IDs the previous scan reached (the item
// cache, cache.js), the first query asks for the children of all of them and
// the root together. Nothing of it is trusted beyond that fresh answer: the
// tree is walked again from the freshly listed root, level by level, so a
// folder moved out of the tree or deleted is never reached and the rows
// listed under it are dropped; a folder reached for the first time (new or
// moved in) is listed then, by level. A warm query Google refuses or answers
// with 404 (a known folder is gone) falls back to the cold listing from the
// root; an access failure fails the scan as before.
//
// Every per-item rule of the connector is applied while walking, per folder,
// in the order Drive lists them: hidden names, secret-bearing names, unsafe
// names, duplicate names, shortcuts, Google-native and other files, depth and
// entry limits.
import { DOC_MIME, FOLDER_MIME, GOOGLE_APPS_PREFIX, SHORTCUT_MIME, parentBatches } from '@foliwake/google-docs/drive';
import { SourceFailure, checkOperation } from '@foliwake/google-docs/http';

import { listedFields } from './settle.js';

/**
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {'folder' | 'page' | 'doc' | 'image' | 'shortcut' | 'native' | 'other'} EntryKind
 *
 * @typedef {object} Entry  One listed Drive item of the tree.
 * @property {string} id
 * @property {string} path     Path relative to the configured folder (or subfolder).
 * @property {EntryKind} kind
 * @property {string} mimeType
 * @property {string | null} md5
 * @property {string | null} sha256  Drive's sha256Checksum (absent: null; such an image is read in every sync)
 * @property {number | null} size
 * @property {string | null} headRevision Drive's headRevisionId (null when not listed)
 * @property {string | null} revision `md5:<md5Checksum>`; null when Drive gave no checksum (such a file is refused)
 * @property {boolean} secretName  its name contains a credential value of this source (never shown, refused)
 * @property {string | null} modifiedTime  Drive's modifiedTime (display only)
 * @property {string | null} modifiedBy  the last editor's display name (display only; null when absent or carrying a secret)
 * @property {string | null} [version]  a Google Docs document's Drive `version` (kind doc only; null when not listed)
 * @property {string} [shown]  a Google Docs document's folder-relative path with its own name (kind doc only)
 *
 * @typedef {object} TreeListing
 * @property {Map<string, Entry>} byPath
 * @property {string[]} warnings  skipped items, already safe to show
 * @property {number} hidden      hidden items skipped
 * @property {string[]} folders   IDs of every folder reached, the root first (the next scan's warm query)
 * @property {'cold' | 'warm' | 'warm-fallback'} mode
 * @property {Map<string, Entry[]>} collisions  page paths a document shares with a Markdown file or another
 *   document (`docs: read`): every claimant, the first listed first; none of them is in `byPath`
 */

/**
 * The fields of every listed child; `parents` tells the folders of one query apart. `modifiedTime` and
 * the last editor's display name (never the e-mail address or photo) come with the same request; they
 * are shown in the pending view only (ItemDescriptor.modifiedAt / modifiedBy), never cached or logged.
 */
export const CHILD_FIELDS =
  'id,name,mimeType,parents,md5Checksum,sha256Checksum,headRevisionId,size,trashed,modifiedTime,lastModifyingUser(displayName)';
/** The fields when Google Docs documents are read: also each file's Drive `version` (a document's revision). */
export const CHILD_FIELDS_WITH_VERSION = `${CHILD_FIELDS},version`;
const PAGE_SIZE = 1000; // Drive's maximum for files.list
const MAX_DEPTH = 32;
/** At most this many items in one folder and in the whole tree. */
export const MAX_ENTRIES = 50_000;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** @param {string} name a Drive file name */
export const extensionOf = (name) => {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
};

/** A Drive name usable as one path segment: no '/', backslash or control characters, not '.' or '..'. @param {string} name */
export const safeName = (name) =>
  name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !CONTROL.test(name);

/**
 * @typedef {object} TreeContext
 * @property {{ listParents: (op: OperationContext, ids: readonly string[], driveId: string | null, token: string | null,
 *   options: { fields: string, pageSize: number }) => Promise<{ files: Array<Record<string, any>>, next: string | null }> }} drive
 * @property {(text: string) => boolean} leaks  whether a text carries a secret of this source
 * @property {(relative: string, id?: string | null) => string} shownPath
 * @property {(value: unknown) => string} shownMeta
 * @property {Readonly<Record<string, string>>} mediaTypes  the image extensions read
 * @property {boolean} [readDocs]  `docs: read`: Google Docs documents are pages (kind doc), named `<name>.md`
 */

/**
 * Lists the whole tree below `root`. `known`: folder IDs a previous scan reached (warm listing), or null.
 * Throws SourceFailure for access problems, ambiguous names and exhausted limits (never a partial tree).
 * @param {TreeContext} ctx
 * @param {OperationContext} op
 * @param {{ id: string, driveId: string | null }} root
 * @param {readonly string[] | null} known
 * @returns {Promise<TreeListing>}
 */
export async function listTree(ctx, op, root, known) {
  /** @type {Map<string, Array<Record<string, any>>>} folder ID → its children, as listed in this scan */
  const listed = new Map();
  /** @type {TreeListing['mode']} */
  let mode = 'cold';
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
  /** @type {Map<string, Entry>} */
  const byPath = new Map();
  /** @type {string[]} */
  const warnings = [];
  /** @type {Array<{ shown: string, copies: string[] }>} */
  const duplicates = [];
  /** @type {string[]} */
  const folders = [];
  const counts = { hidden: 0 };
  /** @type {Map<string, Entry[]>} */
  const collisions = new Map();
  /** @type {Array<{ id: string, rel: string, depth: number }>} */
  let level = [{ id: root.id, rel: '', depth: 0 }];
  while (level.length > 0) {
    checkOperation(op);
    await listChildrenOf(
      ctx,
      op,
      level.filter((f) => !listed.has(f.id)).map((f) => f.id),
      root.driveId,
      listed,
    );
    /** @type {typeof level} */
    const next = [];
    for (const folder of level) {
      folders.push(folder.id);
      for (const child of walkFolder(ctx, folder, listed.get(folder.id) ?? [], {
        byPath,
        warnings,
        duplicates,
        counts,
        collisions,
      }))
        next.push(child);
    }
    level = next;
  }
  if (duplicates.length > 0) {
    // Each name with every copy (its file ID and modified time), so the author can tell which one to remove.
    const named = duplicates.slice(0, 5).map((d) => `${d.shown} (${d.copies.join('; ')})`);
    const list = `${named.join(', ')}${duplicates.length > 5 ? ` and ${duplicates.length - 5} more` : ''}`;
    throw new SourceFailure(
      'SOURCE_UNSUPPORTED',
      `Drive holds more than one item with the same name in one folder: ${list}; the content is ambiguous`,
      {
        fix:
          'Rename or delete the extra copies in Google Drive (Drive allows equal names; a file system, and Foliwake, do not). ' +
          'Drive for desktop may show them as "name (1).md".',
      },
    );
  }
  for (const path of collisions.keys()) byPath.delete(path);
  return { byPath, warnings, hidden: counts.hidden, folders, mode, collisions };
}

/**
 * The children of `folderIds` into `listed` (every ID gets an entry, empty when it has none):
 * batched queries, every page; a query Google refuses is split in halves, a single folder's refusal thrown.
 * @param {TreeContext} ctx
 * @param {OperationContext} op
 * @param {readonly string[]} folderIds
 * @param {string | null} driveId
 * @param {Map<string, Array<Record<string, any>>>} listed
 */
async function listChildrenOf(ctx, op, folderIds, driveId, listed) {
  const options = { fields: ctx.readDocs ? CHILD_FIELDS_WITH_VERSION : CHILD_FIELDS, pageSize: PAGE_SIZE };
  /** @param {string[]} batch */
  const listBatch = async (batch) => {
    /** @type {Map<string, Array<Record<string, any>>>} */
    const found = new Map(batch.map((id) => [id, []]));
    let pageToken = null;
    try {
      do {
        checkOperation(op);
        const page = await ctx.drive.listParents(op, batch, driveId, pageToken, options);
        for (const file of page.files) {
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
        pageToken = page.next;
      } while (pageToken !== null);
    } catch (error) {
      if (!(error instanceof SourceFailure && 'queryRejected' in error) || batch.length === 1) throw error;
      const half = Math.ceil(batch.length / 2);
      await listBatch(batch.slice(0, half));
      await listBatch(batch.slice(half));
      return;
    }
    for (const [id, children] of found) listed.set(id, children);
  };
  for (const batch of parentBatches(folderIds, driveId, options)) await listBatch(batch);
}

/**
 * The connector's rules for the children of one folder: entries into `state.byPath`, skipped items
 * into `state.warnings`; returns the subfolders to walk next.
 * @param {TreeContext} ctx
 * @param {{ id: string, rel: string, depth: number }} folder
 * @param {Array<Record<string, any>>} rows
 * @param {{ byPath: Map<string, Entry>, warnings: string[], duplicates: Array<{ shown: string, copies: string[] }>,
 *   counts: { hidden: number }, collisions: Map<string, Entry[]> }} state
 * @returns {Array<{ id: string, rel: string, depth: number }>}
 */
function walkFolder(ctx, folder, rows, state) {
  const { byPath, warnings, duplicates } = state;
  const { leaks, shownPath, shownMeta, mediaTypes } = ctx;
  /** @type {Array<{ id: string, rel: string, depth: number }>} */
  const subfolders = [];
  /** Every copy of a relevant name: its file ID and modified time (shown when the name is not unique). @type {Map<string, string[]>} */
  const names = new Map();
  for (const raw of rows) {
    const name = typeof raw.name === 'string' ? raw.name : '';
    const mimeType = typeof raw.mimeType === 'string' ? raw.mimeType : '';
    const rel = folder.rel === '' ? name : `${folder.rel}/${name}`;
    const shown = shownPath(rel, typeof raw.id === 'string' ? raw.id : null);
    if (name.startsWith('.')) {
      state.counts.hidden += 1;
      continue;
    }
    const kind = kindOf(ctx, name, mimeType);
    const relevant = kind === 'folder' || kind === 'page' || kind === 'doc' || kind === 'image';
    // The secret check runs on every form of the name (raw, escape-stripped, entity- and
    // percent-decoded, its key skeleton) BEFORE the name is used in any text; a matching name is
    // never printed. Parent folders with such names are never entered, so `folder.rel` is safe.
    const secretName = leaks(name);
    if (secretName && (kind !== 'page' || !safeName(name))) {
      const where = folder.rel === '' ? 'the folder' : shownPath(folder.rel);
      warnings.push(
        `an item in ${where} is skipped: its name contains a credential value of this source (rename it and rotate the credential)`,
      );
      continue;
    }
    if (!safeName(name)) {
      if (relevant) {
        warnings.push(`${JSON.stringify(shown)} is skipped: its name contains "/", a backslash or control characters`);
      }
      continue;
    }
    if (relevant) {
      // A document "ru.md" (a Markdown file opened in Google Docs) is not a second copy of the file
      // "ru.md": both claim one page path, which is a page error of both (collisions), not of the scan.
      const key = kind === 'doc' ? `doc:${name}` : name;
      const copies = names.get(key) ?? [];
      names.set(key, copies);
      const modified = typeof raw.modifiedTime === 'string' ? raw.modifiedTime : 'at an unknown time';
      copies.push(`file id ${leaks(String(raw.id)) ? '(withheld)' : String(raw.id)}, modified ${modified}`);
      if (copies.length === 2) duplicates.push({ shown, copies });
      if (copies.length > 1) continue;
    }
    if (kind === 'shortcut') warnings.push(`${shown} is a Drive shortcut; shortcuts are not followed`);
    else if (kind === 'native') {
      const docs = mimeType.endsWith('.document') ? ' (Google Docs documents are read by a google-docs source)' : '';
      const type = shownMeta(mimeType.slice(GOOGLE_APPS_PREFIX.length));
      warnings.push(`${shown} is a Google-native file (${type}), not a Markdown file or image; it is skipped${docs}`);
    } else if (kind === 'other')
      warnings.push(`${shown} is skipped: only .md files and ${Object.keys(mediaTypes).join(', ')} images are read`);
    const entry = entryOf(raw, kind === 'doc' ? docPath(folder.rel, name) : rel, kind, secretName, leaks);
    if (kind === 'doc') entry.shown = rel;
    if (claimsTakenPath(byPath, state.collisions, entry)) continue;
    // A relevant entry wins over an irrelevant one of the same name (e.g. a Google Doc named like a file).
    if (byPath.has(entry.path) && !relevant) continue;
    byPath.set(entry.path, entry);
    if (byPath.size > MAX_ENTRIES) {
      throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `the folder tree holds more than ${MAX_ENTRIES} items`, {
        fix: 'Use a subfolder or split the folder.',
      });
    }
    if (kind === 'folder') {
      if (folder.depth + 1 > MAX_DEPTH) {
        throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `${shown} is nested deeper than ${MAX_DEPTH} folders`, {
          fix: 'Flatten the folder structure.',
        });
      }
      subfolders.push({ id: String(raw.id), rel, depth: folder.depth + 1 });
    }
  }
  return subfolders;
}

/**
 * What a listed row is for this connector.
 * @param {TreeContext} ctx @param {string} name @param {string} mimeType
 * @returns {EntryKind}
 */
function kindOf(ctx, name, mimeType) {
  if (mimeType === FOLDER_MIME) return 'folder';
  if (mimeType === SHORTCUT_MIME) return 'shortcut';
  if (mimeType === DOC_MIME && ctx.readDocs === true) return 'doc';
  if (mimeType.startsWith(GOOGLE_APPS_PREFIX)) return 'native';
  if (name.endsWith('.md')) return 'page';
  if (Object.hasOwn(ctx.mediaTypes, extensionOf(name))) return 'image';
  return 'other';
}

/**
 * The page path of a Google Docs document: its name plus `.md` (a document "ru" is the page file "ru.md"),
 * without doubling a `.md` the name already has (a Markdown file opened in Google Docs keeps it).
 * @param {string} folderRel @param {string} name
 */
export function docPath(folderRel, name) {
  const stem = name.endsWith('.md') ? name.slice(0, -3) : name;
  return folderRel === '' ? `${stem}.md` : `${folderRel}/${stem}.md`;
}

/**
 * The entry of a listed row at `path`. A document's revision is its Drive `version` (a number that grows
 * with every change); a file's is its md5Checksum.
 * @param {Record<string, any>} raw @param {string} path @param {EntryKind} kind @param {boolean} secretName
 * @param {(text: string) => boolean} leaks
 * @returns {Entry}
 */
export function entryOf(raw, path, kind, secretName, leaks) {
  const listed = listedFields(raw);
  const mimeType = typeof raw.mimeType === 'string' ? raw.mimeType : '';
  const version = typeof raw.version === 'string' && /^\d{1,30}$/.test(raw.version) ? raw.version : null;
  const revision =
    kind === 'doc' ? (version === null ? null : `version:${version}`) : listed.md5 ? `md5:${listed.md5}` : null;
  const own = kind === 'doc' ? { version } : {};
  return { id: String(raw.id), path, kind, mimeType, ...listed, revision, secretName, ...editedBy(raw, leaks), ...own };
}

/**
 * Whether `entry` claims a page path a document or Markdown file already claims, when one of them is a
 * document: then every claimant is recorded in `collisions` (none is read; each is a page error).
 * @param {Map<string, Entry>} byPath @param {Map<string, Entry[]>} collisions @param {Entry} entry
 */
function claimsTakenPath(byPath, collisions, entry) {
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

/**
 * Display-only metadata of a listed row: Drive's modifiedTime and the last editor's display name
 * (an untrusted string; the engine cuts and cleans it again). A name carrying a credential value is dropped.
 * @param {Record<string, any>} raw
 * @param {(text: string) => boolean} leaks
 * @returns {{ modifiedTime: string | null, modifiedBy: string | null }}
 */
function editedBy(raw, leaks) {
  const time = typeof raw.modifiedTime === 'string' && raw.modifiedTime.length <= 40 ? raw.modifiedTime : null;
  const user = raw.lastModifyingUser;
  const name =
    user !== null && typeof user === 'object' && typeof user.displayName === 'string'
      ? user.displayName.slice(0, 1000)
      : null;
  return { modifiedTime: time, modifiedBy: name !== null && name.trim() !== '' && !leaks(name) ? name : null };
}
