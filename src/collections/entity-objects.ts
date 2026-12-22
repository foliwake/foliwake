// The objects of the entity binding domain (structured-content.md §4.4, §5.5): what one bound collection version
// roots for the shared retention walk (src/bindings/retention.ts), and whether it can still be read. A version roots
// its record, its rules, rows and index blobs, and its derivation records, which are named by their own digests
// and so are kept by prefix. The raw table it was read from lives and dies with its snapshot.
import type { DomainObjects, DomainRoots } from '../bindings/retention.js';
import type { Store } from '../store/types.js';
import { blobKey, COLLECTIONS_PREFIX, readVersionRecord, versionKey } from './version-store.js';

const BLOBS = ['rules', 'rows', 'index'] as const;

function derivationsPrefix(id: string): string {
  return `${COLLECTIONS_PREFIX}derivations/${id}/`;
}

/** Thrown when a bound version's record is gone: the blobs it names cannot be listed, so a scan is incomplete. */
export class VersionRecordMissing extends Error {}

/** The objects a stored version roots: its record, its blobs and its derivations. */
async function versionRoots(store: Pick<Store, 'get'>, _name: string, version: unknown): Promise<DomainRoots> {
  const id = String(version);
  const roots: DomainRoots = { keys: [versionKey(id)], prefixes: [derivationsPrefix(id)] };
  const record = (await readVersionRecord(store, id)) as Record<string, unknown> | null;
  if (record === null) throw new VersionRecordMissing(`${versionKey(id)} is bound and not in the store`);
  for (const blob of BLOBS) {
    const digest = record[blob];
    if (typeof digest === 'string') roots.keys.push(blobKey(digest));
  }
  return roots;
}

/** The entity domain of the retention walk. */
export const ENTITY_OBJECTS: DomainObjects = { roots: versionRoots };

/** The bound versions of `versions` whose record the store no longer has, sorted by collection. */
export async function missingVersions(
  store: Pick<Store, 'get'>,
  versions: Readonly<Record<string, string>>,
): Promise<string[]> {
  const missing: string[] = [];
  for (const name of Object.keys(versions).sort()) {
    if ((await readVersionRecord(store, versions[name]!)) === null) missing.push(name);
  }
  return missing;
}
