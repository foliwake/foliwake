// The keys of the media catalog in a storage move (docs/contracts/media-catalog.md §2.4). Everything below
// `catalog/v1/` but the root is written once: a move copies it create-only, and never removes or replaces one, whatever
// it finds. The root says which journal is the truth, so it is no object to copy: the switch writes it in the new
// storage, after its fence (./catalog-move.ts).
//
// The rule is held in one place: every place of a move is opened guarded (./bounded-read.ts), in one of two ways.
//   copied   for a run: the keys are listed while the storage holds genesis (without it, what is there is an opening
//            that lost its founder, and names nothing); the root is not shown, and a call that would remove or
//            replace one of these keys, or that names the root at all, is a fault of the caller
//   hidden   for a cancel and the removal of an old copy: no such key is shown, and none may be named. A write still on
//            its way must not meet a storage that forgot its journal. A folder is removed whole only when it holds none
//            (`mayRemoveFolder`).
import { CATALOG_PREFIX, EPOCH_KEY, GENESIS_KEY } from '../../catalog/journal/keys.js';
import { holdsCatalogKey } from '../../catalog/journal/presence.js';
import { type BucketAdmin, bucketAdmin } from '../../store/bucket-admin.js';
import type { S3StoreOptions } from '../../store/s3.js';
import type { Place } from './records.js';

export const isCatalogKey = (key: string): boolean => key.startsWith(CATALOG_PREFIX);
export const isCatalogRoot = (key: string): boolean => key === EPOCH_KEY;

/** How a place treats the keys of a catalog. */
export type CatalogKeys = 'copied' | 'hidden';

type Call = (...args: unknown[]) => unknown;

/** The calls that take an object away or put another in its place. */
const DESTRUCTIVE: ReadonlySet<string> = new Set(['remove', 'putIfMatch']);

/** Whether the call `name` of a port may name `key`. */
function mayName(keys: CatalogKeys, name: string, key: string): boolean {
  if (!isCatalogKey(key)) return true;
  return keys === 'copied' && !isCatalogRoot(key) && !DESTRUCTIVE.has(name);
}

/** A port whose calls take a key, or a list of keys, first: one that names a key it may not is refused. */
function refusingProtected<T extends object>(port: T, keys: CatalogKeys): T {
  const guard =
    (name: string, call: Call): Call =>
    (first, ...rest) => {
      const named: unknown[] = Array.isArray(first) ? first : [first];
      if (named.some((key) => typeof key === 'string' && !mayName(keys, name, key))) {
        throw new Error(`A storage move does not call ${name} for this key of the media catalog.`);
      }
      return call.call(port, first, ...rest);
    };
  const members = Object.entries(port).map(([name, member]) => [
    name,
    typeof member === 'function' ? guard(name, member as Call) : member,
  ]);
  return Object.fromEntries(members) as T;
}

/** A listing of `admin` with the catalog's keys a move may be shown: asked again for each listing. */
async function* shownKeys({ store, admin }: Place, keys: CatalogKeys, options?: Parameters<BucketAdmin['list']>[0]) {
  const isCopied = keys === 'copied' && (await store.get(GENESIS_KEY)).status === 'ok';
  for await (const page of admin.list(options)) {
    const kept = page.filter(({ key }) => !isCatalogKey(key) || (isCopied && !isCatalogRoot(key)));
    if (kept.length > 0) yield kept;
  }
}

/** A place of a move, the keys of its catalog treated as `keys` says. */
export function guardedPlace(place: Place, keys: CatalogKeys): Place {
  const list: BucketAdmin['list'] = (options) => shownKeys(place, keys, options);
  return { store: refusingProtected(place.store, keys), admin: { ...refusingProtected(place.admin, keys), list } };
}

/** Whether a local folder may be removed whole: it holds no key of a catalog. */
export const mayRemoveFolder = async (config: S3StoreOptions): Promise<boolean> =>
  !(await holdsCatalogKey(bucketAdmin(config)));
