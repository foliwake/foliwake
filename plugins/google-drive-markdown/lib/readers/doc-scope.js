// A requested scope of Google Docs documents listed by file ID, without listing the folder (F1): one
// files.get per document and its parent chain up to the root folder (doc-folders.js, with this scan's own
// folder map, never an older name). Only with `identity: "file-id"` and `docs: read`, where a document's
// native ID is its file ID. The scan then lists exactly the found documents (ScanHandle.listed 'scope');
// the engine keeps every other item as its base snapshot has it.
//
// Anything a by-ID listing cannot decide the way the folder listing would gives null, and the caller lists
// the whole tree: an ID that is not a Google Docs document (a Markdown file or image needs the folder), a
// name carrying a credential value. A document that is gone, trashed or outside the root folder is not
// listed (the engine then removes it, as a full listing would). Two items of one name in a folder, or a
// document and a Markdown file claiming one page file, are found by the next full listing only.
import { DOC_MIME } from '@foliwake/google-docs/drive';

import { DOWNLOADS_AT_ONCE } from '../policy.js';
import { CHILD_FIELDS_WITH_VERSION, entryOf } from '../tree.js';
import { documentPath } from './doc-folders.js';
import { docItem } from './doc-items.js';

/**
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {import('../plugin.js').Session} Session
 * @typedef {import('../tree.js').Entry} Entry
 * @typedef {import('../read-markdown.js').PageItem} PageItem
 */

/**
 * The documents of `nativeIds` as a listing would give them, or null when the folder must be listed.
 * @param {Session} session @param {readonly string[]} nativeIds @param {OperationContext} op
 * @returns {Promise<{ byPath: Map<string, Entry>, items: PageItem[] } | null>}
 */
export async function listedById(session, nativeIds, op) {
  if (!session.byFileId || session.settings.docs !== 'read') return null;
  /** @type {Map<string, Promise<any>>} */
  const fresh = new Map();
  const ids = [...new Set(nativeIds)];
  /** @type {Array<Entry | null | 'tree'>} */
  const found = new Array(ids.length);
  let cursor = 0;
  const worker = async () => {
    for (let index = cursor++; index < ids.length; index = cursor++) {
      found[index] = await entryById(session, op, /** @type {string} */ (ids[index]), fresh);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DOWNLOADS_AT_ONCE, ids.length) }, worker));
  if (found.includes('tree')) return null;
  const entries = /** @type {Entry[]} */ (found.filter((entry) => entry !== null));
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  if (byPath.size !== entries.length) return null; // two documents claim one page file: the folder decides
  return { byPath, items: entries.map((entry, index) => docItem(session, entry, index)) };
}

/**
 * One document by its file ID: its entry, null when it is not part of the source, 'tree' when only the
 * folder listing can tell.
 * @param {Session} session @param {OperationContext} op @param {string} id @param {Map<string, Promise<any>>} fresh
 * @returns {Promise<Entry | null | 'tree'>}
 */
async function entryById(session, op, id, fresh) {
  const { safe } = session;
  if (safe.leaks(id)) return 'tree';
  const raw = await session.drive.getFile(op, id, CHILD_FIELDS_WITH_VERSION, 'Google Docs document metadata');
  if (raw === null || raw.trashed === true) return null;
  if (raw.mimeType !== DOC_MIME) return 'tree';
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (safe.leaks(name)) return 'tree';
  const parents = Array.isArray(raw.parents) ? raw.parents.filter((p) => typeof p === 'string') : [];
  const where = await documentPath(session, op, { name, parents }, fresh);
  if (where === null) return null;
  const entry = entryOf(raw, where.path, 'doc', false, safe.leaks);
  entry.shown = where.shown;
  return entry;
}
