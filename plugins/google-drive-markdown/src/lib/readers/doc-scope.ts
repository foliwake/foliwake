// A requested scope of Google Docs documents listed by file ID, without listing the folder (F1): one
// files.get per document and its parent chain up to the root folder (doc-folders.ts, with this scan's own
// folder map, never an older name). Only with `identity: "file-id"` and `docs: read`, where a document's
// native ID is its file ID. The scan then lists exactly the found documents (ScanHandle.listed 'scope');
// the engine keeps every other item as its base snapshot has it.

/*
 * Anything a by-ID listing cannot decide the way the folder listing would gives null, and the caller lists
 * the whole tree: an ID that is not a Google Docs document (a Markdown file or image needs the folder), a
 * name carrying a credential value. A document that is gone, trashed or outside the root folder is not
 * listed (the engine then removes it, as a full listing would). Two items of one name in a folder, or a
 * document and a Markdown file claiming one page file, are found by the next full listing only.
 */
import { DOC_MIME } from '@foliwake/google-docs/drive';
import type { OperationContext } from 'foliwake/plugin-api';

import { DOWNLOADS_AT_ONCE } from '../policy.js';
import type { PageItem } from '../read-markdown.js';
import type { Session } from '../session.js';
import { CHILD_FIELDS_WITH_VERSION, entryOf, type Entry, type TableFiles } from '../tree.js';
import { documentPath, type Fresh } from './doc-folders.js';
import { docItem } from './doc-items.js';

/** A listing by file ID: its documents; no Sheets, no table files and no root folder. */
type ByIdListing = {
  byPath: Map<string, Entry>;
  items: PageItem[];
  sheets: Map<string, { id: string; count: number }>;
  tableFiles: TableFiles;
  root: string | null;
};

/** The documents of `nativeIds` as a listing would give them, or null when the folder must be listed. */
export async function listedById(
  session: Session,
  nativeIds: readonly string[],
  op: OperationContext,
): Promise<ByIdListing | null> {
  if (!session.byFileId || session.settings.docs !== 'read') return null;
  const fresh = new Map<string, Promise<any>>();
  const ids = [...new Set(nativeIds)];
  const found: Array<Entry | null | 'tree'> = new Array(ids.length);
  let cursor = 0;
  const worker = async () => {
    for (let index = cursor++; index < ids.length; index = cursor++) {
      found[index] = await entryById(session, op, ids[index] as string, fresh);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DOWNLOADS_AT_ONCE, ids.length) }, worker));
  if (found.includes('tree')) return null;
  const entries = found.filter((entry) => entry !== null) as Entry[];
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  if (byPath.size !== entries.length) return null; // two documents claim one page file: the folder decides
  const items = entries.map((entry, index) => docItem(session, entry, index));
  const sheets = new Map<string, { id: string; count: number }>();
  return { byPath, items, sheets, tableFiles: new Map(), root: null };
}

/**
 * One document by its file ID: its entry, null when it is not part of the source, 'tree' when only the
 * folder listing can tell.
 */
async function entryById(
  session: Session,
  op: OperationContext,
  id: string,
  fresh: NonNullable<Fresh>,
): Promise<Entry | null | 'tree'> {
  const { safe } = session;
  if (safe.leaks(id)) return 'tree';
  const raw = await session.drive.getFile(op, id, CHILD_FIELDS_WITH_VERSION, 'Google Docs document metadata');
  if (raw === null || raw.trashed === true) return null;
  if (raw.mimeType !== DOC_MIME) return 'tree';
  const name = typeof raw.name === 'string' ? raw.name : '';
  if (safe.leaks(name)) return 'tree';
  const parents = Array.isArray(raw.parents) ? raw.parents.filter((p: unknown) => typeof p === 'string') : [];
  const where = await documentPath(session, op, { name, parents }, fresh);
  if (where === null) return null;
  const entry = entryOf(raw, where.path, 'doc', false, safe.leaks);
  entry.shown = where.shown;
  return entry;
}
