// The documents of a collection in the pinned folder (docs/contracts/structured-content.md §5.7), listed apart from its
// pages (folder-index.ts) and read as table files are (table-files.ts).
import type { CollectionDocumentItem, RepositoryEntry } from 'foliwake/plugin-api';

import { codedError } from './failures.js';
import type { SessionTools } from './session-tools.js';

/** Every file below `root`; its Git object and mode say whether it changed. */
export function listedDocuments(
  tools: SessionTools,
  entries: ReadonlyMap<string, RepositoryEntry>,
  root: string,
): CollectionDocumentItem[] {
  const own = [...entries].filter(([name]) => tools.collectionDocumentRoot(name) === root);
  const isExact = own.every(([name]) => name === root || name.startsWith(`${root}/`));
  if (entries.get(root)?.type !== 'tree' || !isExact) {
    const message = `there is no folder ${tools.repoPath(root)}, spelled exactly so, for a collection's documents`;
    throw codedError('SOURCE_ITEM_MISSING', message);
  }
  const files = own.filter(([, entry]) => entry.type !== 'tree');
  return files.map(([path, { mode, oid }]) => ({ path, fingerprint: `git:${mode}:${oid}` }));
}
