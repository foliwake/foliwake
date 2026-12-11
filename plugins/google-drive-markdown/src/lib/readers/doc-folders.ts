// Where a Google Docs document lives in the source folder, found without listing the folder: its parent
// chain (files.get per folder) up to the source's root folder, for the author's view (doc-item.ts).

/*
 * Where a Google Docs document lives in the source folder, found without listing the folder: its parent
 * chain (files.get per folder) up to the source's root folder. Used by the author's view (doc-item.ts),
 * which reads ONE document by its file ID. The folders and the root are kept in this process's memory for
 * FOLDER_TTL_MS (a folder renamed meanwhile shows its old name in a view for at most that long; a sync lists
 * the folder as always). A document outside the root folder, or under a folder the listing would skip
 * (hidden, unusable name, a credential value), has no path: the view treats it as not part of the source.
 */
import { FOLDER_MIME } from '@foliwake/google-docs/drive';
import type { OperationContext } from 'foliwake/plugin-api';

import { rootFolder } from '../drive-api.js';
import type { Session } from '../session.js';
import { docPath, safeName } from '../tree.js';

type Folder = { name: string; parents: string[]; folder: boolean };
/** A sync's own folder map (null: the view's FOLDER_TTL_MS memory). */
export type Fresh = Map<string, Promise<any>> | null;

/** How long a folder's name and parents, and a source's root folder, are reused. */
export const FOLDER_TTL_MS = 5 * 60 * 1000;
const FOLDER_FIELDS = 'id,name,mimeType,parents,trashed';
const MAX_DEPTH = 32;
const MAX_KEPT = 2048;

const kept = new Map<string, { at: number; value: Promise<any> }>();

/**
 * `read()` once per key and FOLDER_TTL_MS; a failed read is not kept. With `fresh` (a sync's own map), once
 * per key in that map instead: a sync never takes a folder name older than its own scan.
 */
function remembered<T>(key: string, read: () => Promise<T>, fresh: Fresh = null): Promise<T> {
  if (fresh !== null) {
    const known = fresh.get(key);
    if (known) return known;
    const value = read();
    fresh.set(key, value);
    return value;
  }
  const now = Date.now();
  const known = kept.get(key);
  if (known && now - known.at < FOLDER_TTL_MS) return known.value;
  const value = read();
  kept.set(key, { at: now, value });
  value.catch(() => kept.delete(key));
  while (kept.size > MAX_KEPT) {
    kept.delete(kept.keys().next().value as string);
  }
  return value;
}

/** Tests only: forget every remembered folder. */
export function forgetDocFolders() {
  kept.clear();
}

const cachedRoot = (
  session: Session,
  op: OperationContext,
  fresh: Fresh,
): Promise<{ id: string; driveId: string | null }> =>
  remembered(
    JSON.stringify(['root', session.sourceId, session.settings.folderId, session.settings.subfolder]),
    () => rootFolder(session, op),
    fresh,
  );

/** A folder of the chain, or null when it is gone, trashed or not a folder. */
const folderOf = (session: Session, op: OperationContext, id: string, fresh: Fresh): Promise<Folder | null> =>
  remembered(
    JSON.stringify(['folder', session.sourceId, id]),
    async () => {
      const file = await session.drive.getFile(op, id, FOLDER_FIELDS, 'Drive folder metadata');
      if (file === null || file.trashed === true) return null;
      const parents = Array.isArray(file.parents) ? file.parents.filter((p: unknown) => typeof p === 'string') : [];
      const name = typeof file.name === 'string' ? file.name : '';
      return { name, parents, folder: file.mimeType === FOLDER_MIME };
    },
    fresh,
  );

/** Whether the listing would enter a folder or read a document of this name. */
const usableName = (session: Session, name: string) =>
  safeName(name) && !name.startsWith('.') && !session.safe.leaks(name);

/**
 * The page file of a document (`lesson/ru.md`, relative to the root folder), or null when it is not in
 * the source folder as a listing would read it. `document`: its Drive name and parents; `fresh`: a sync's
 * own folder map (null: the view's FOLDER_TTL_MS memory).
 */
export async function documentPath(
  session: Session,
  op: OperationContext,
  document: { name: string; parents: string[] },
  fresh: Fresh = null,
): Promise<{ path: string; shown: string } | null> {
  if (!usableName(session, document.name)) return null;
  const root = await cachedRoot(session, op, fresh);
  const folders: string[] = [];
  let parents = document.parents;
  for (let depth = 0; depth <= MAX_DEPTH; depth += 1) {
    const [parent] = parents;
    if (parents.length !== 1 || parent === undefined) return null;
    if (parent === root.id) {
      const rel = folders.reverse().join('/');
      return { path: docPath(rel, document.name), shown: rel === '' ? document.name : `${rel}/${document.name}` };
    }
    const folder = await folderOf(session, op, parent, fresh);
    if (folder === null || !folder.folder || !usableName(session, folder.name)) return null;
    folders.push(folder.name);
    parents = folder.parents;
  }
  return null;
}
