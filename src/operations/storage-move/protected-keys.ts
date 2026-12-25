// The keys no step of a storage move touches: those of the media catalog (docs/contracts/media-catalog.md §2.4). A site
// with a catalog is not moved, so what a storage of a move may still hold or get is an opening or genesis of a founding
// that lost its writer. It must never reach the journal the site may have founded on its other storage, and it is not
// removed either: genesis can land after its opening was deleted, and a storage used again would then hold a genesis
// that names nothing.
//
// The rule is held in one place: every place of a move is opened guarded (./bounded-read.ts), so the plan of a copy,
// the copy, the check, the sweep, a cancel and the removal of an old copy are never shown such a key and cannot name
// one. A bucket's listing does send these keys (a service lists whole prefixes); they are dropped before any step sees
// them. Rows of such keys that an earlier version recorded are dropped as a run starts (./run.ts). A folder is removed
// whole only when it holds none (`mayRemoveFolder`).
import type { DatabaseSync } from 'node:sqlite';

import { CATALOG_PREFIX } from '../../catalog/journal/keys.js';
import { holdsCatalogKey } from '../../catalog/journal/presence.js';
import { type BucketAdmin, bucketAdmin } from '../../store/bucket-admin.js';
import type { S3StoreOptions } from '../../store/s3.js';
import type { Place } from './records.js';

export const isProtectedKey = (key: string): boolean => key.startsWith(CATALOG_PREFIX);

type Call = (...args: unknown[]) => unknown;

/** A port whose calls take a key, or a list of keys, first: one that names a protected key is a fault of the caller. */
function refusingProtected<T extends object>(port: T): T {
  const guard =
    (call: Call): Call =>
    (first, ...rest) => {
      const keys: unknown[] = Array.isArray(first) ? first : [first];
      if (keys.some((key) => typeof key === 'string' && isProtectedKey(key))) {
        throw new Error('A storage move never reads, writes or deletes a key of the media catalog.');
      }
      return call.call(port, first, ...rest);
    };
  const members = Object.entries(port).map(([name, member]) => [
    name,
    typeof member === 'function' ? guard(member as Call) : member,
  ]);
  return Object.fromEntries(members) as T;
}

async function* withoutProtected(pages: ReturnType<BucketAdmin['list']>): ReturnType<BucketAdmin['list']> {
  for await (const page of pages) {
    const kept = page.filter((item) => !isProtectedKey(item.key));
    if (kept.length > 0) yield kept;
  }
}

/** A place of a move, its protected keys out of reach. */
export function guardedPlace({ store, admin }: Place): Place {
  const list: BucketAdmin['list'] = (options) => withoutProtected(admin.list(options));
  return { store: refusingProtected(store), admin: { ...refusingProtected(admin), list } };
}

/** Whether a local folder may be removed whole: it holds no protected key. */
export const mayRemoveFolder = async (config: S3StoreOptions): Promise<boolean> =>
  !(await holdsCatalogKey(bucketAdmin(config)));

const DROP_ROWS_SQL = `DELETE FROM storage_move_objects WHERE move_id = ? AND key >= ? AND substr(key, 1, ?) = ?`;

/** Drops the move's rows of protected keys, recorded by a version that copied them. */
export function dropProtectedRows(db: DatabaseSync, moveId: string): void {
  db.prepare(DROP_ROWS_SQL).run(moveId, CATALOG_PREFIX, CATALOG_PREFIX.length, CATALOG_PREFIX);
}
