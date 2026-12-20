// Collection inputs are private (docs/contracts/structured-content.md §5.3): the content-root-relative paths of the
// tables a code release's collections read, which a page may not link as data files. A build of a working folder
// or a pinned snapshot refuses such a link (CONTENT_DATA_IS_COLLECTION_INPUT).
import type { DataSettings } from '../files/kinds.js';
import type { CodeReleaseId } from '../publish/records.js';
import type { Store } from '../store/types.js';
import { readCodeCollections } from './code-configs.js';

/**
 * The reserved paths of a content root. A combined root holds each source under `<source>/`; a single-source root
 * is one source, so every collection's path is reserved there (a collection of another source reads nothing from
 * it anyway, and reserving more never publishes more).
 */
export async function reservedInputs(
  store: Pick<Store, 'get'>,
  codeRelease: CodeReleaseId,
  sourceRoots: readonly string[] | null,
  readRecord?: (key: string) => Promise<unknown>,
): Promise<string[]> {
  const site = await readCodeCollections(store, codeRelease, readRecord);
  const collections = [...(site?.collections.values() ?? [])];
  if (sourceRoots === null) return collections.map((c) => c.from.path);
  return collections.filter((c) => sourceRoots.includes(c.from.source)).map((c) => `${c.from.source}/${c.from.path}`);
}

/** The data setting of a build with its reserved paths; unchanged when there are none. */
export function withReserved(data: DataSettings, reserved: readonly string[]): DataSettings {
  return reserved.length === 0 ? data : { ...data, reserved: [...new Set(reserved)].sort() };
}
