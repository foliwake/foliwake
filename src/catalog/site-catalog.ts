// The media catalog of a site, and the one way the engine writes it (docs/contracts/media-catalog.md §2.4). A write
// runs inside the site's state lease with the site's binding checked there, like every other writer of the site's
// storage, so it and the switch of a storage move exclude each other:
//   the write first   it ends before the move's last pass, under the same lease, which carries it over;
//   the switch first  the state binding names the new storage, and the write is refused (STORAGE_MOVED).
// `commit` exists only for the writer that `write` hands to its work. The writer admits calls while the work runs;
// then it takes no more, and the lease is given back only after every call it admitted has ended, awaited by the work
// or not. The journal's own `openCatalog` is not exported by this module's index, and test/catalog/write-path.test.js
// holds every other source file to it.
//
// The binding alone does not say which storage is the site's: between the fence of a move and its last step it names the
// new one, and a cancel may still take that back. So every call also asks the site's entry, the very record a move
// commits: a write inside the lease, a read before it looks and again once it knows its answer.
//
// A request the store has not answered may still land after its commit gave up and the lease is given back. In a move
// that is harmless: a storage a site with a catalog left never serves a site again (./journal/carry.ts). A reset would
// use the same keys again, so it is refused for a storage a founding was ever begun in (./founding.ts).
import { SiteBindingError, readStateBinding } from '../sites/binding-records.js';
import { type GuardedSite, guardStateBinding, hasStorageMoved } from '../sites/binding-guard.js';
import { withStateLease } from '../sources/snapshots.js';
import type { Digest } from '../shared/canonical.js';
import type { Store } from '../store/types.js';
import { CatalogError } from './errors.js';
import { recordFounding } from './founding.js';
import type { CommitAnswer, CommitHooks } from './journal/answers.js';
import type { CommitRequest } from './journal/admission.js';
import { type Catalog, type CatalogInternals, type CatalogRead, openCatalog } from './journal/catalog.js';
import type { Budgets } from './journal/clock.js';
import type { RequestStatus } from './journal/status.js';
import type { CatalogItem } from './journal/types.js';

/** The site a catalog belongs to: whose files it names, the store they are in, and the state its lease is in. */
export interface CatalogSite {
  org: string;
  id: string;
  store: Store;
  /** The storage these settings name; the state binding must name the same. */
  storageTarget: string;
  /** The storage the site's entry names now, read from where a storage move writes it: never a copy kept in memory. */
  entryTarget: () => Promise<string | null>;
  stateDir: string;
  dbPath: string;
  lockWaitMs?: number | undefined;
}

/** What the work of one write may do: read the catalog and commit to it, with nobody else writing the site. */
export type CatalogWriter = Pick<Catalog, 'read' | 'status' | 'commit'>;

/** Its reads answer from the site's storage; one that a storage move overtook is refused (STORAGE_MOVED). */
export interface SiteCatalog {
  read(): Promise<CatalogRead>;
  status(id: string, payload: Digest | null): Promise<RequestStatus>;
  /** The item with this id as entry `seq` left it; null when it had none then. */
  itemAfter(id: string, seq: number): Promise<CatalogItem | null>;
  /**
   * Runs `work` under the site's state lease, its binding checked first: the only way to a commit. It ends after every
   * call the work made through its writer, also one the work did not wait for.
   */
  write<T>(work: (writer: CatalogWriter) => Promise<T>): Promise<T>;
}

const NOT_BOUND = 'The state of this site is not bound to its storage yet; its first release binds it.';
const MOVED = "The site's storage moved; nothing was written. Send the same request again.";

/**
 * Runs `open`, which reads or checks the storage the settings of `site` name; a failure of settings that a storage move
 * has left behind is STORAGE_MOVED, whatever `open` met there. Any other failure stays what it is.
 */
export async function unlessMoved<T>(site: GuardedSite, open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (error) {
    if (!(await hasStorageMoved(site))) throw error;
    throw moved();
  }
}

const moved = () => new CatalogError('STORAGE_MOVED', MOVED, { submitted: false });

/**
 * Refuses settings that name other storage than the site's state binding or its entry; what cannot be read refuses too.
 * Answers since when the storage is the site's: null while the state is bound to none.
 */
async function requireStorage(site: CatalogSite): Promise<string | null> {
  await unlessMoved(site, () => guardStateBinding(site));
  if ((await site.entryTarget()) !== site.storageTarget) throw moved();
  return (await readStateBinding(site.stateDir))?.created_at ?? null;
}

/** Refuses a write unless the state is bound to the storage and the entry names it; called inside the lease. */
async function requireBinding(site: CatalogSite): Promise<void> {
  if ((await requireStorage(site)) === null) throw new SiteBindingError('SITE_NOT_ADOPTED', NOT_BOUND);
}

/**
 * What `look` finds in the storage of `site`, if that was the site's storage from before it looked until its answer was
 * known. What lands in a storage after the site left it is no part of the catalog, and an answer could tell of it.
 */
async function whileThere<T>(site: CatalogSite, look: () => Promise<T>): Promise<T> {
  const since = await requireStorage(site);
  const seen = await unlessMoved(site, look);
  if ((await requireStorage(site)) !== since) throw moved();
  return seen;
}

/** A writer whose calls end inside its lease: `end` takes no more calls and waits for every one it admitted. */
function writerOf(catalog: Catalog): { writer: CatalogWriter; end: () => Promise<void> } {
  const running = new Set<Promise<void>>();
  let isOpen = true;
  const admit = <T>(call: () => Promise<T>): Promise<T> => {
    if (!isOpen) return Promise.reject(new TypeError('This catalog writer has ended: its site lease was given back.'));
    // The same promise is given to the work: a failure the work never looks at is seen here.
    const answer = call();
    const ended: Promise<void> = answer.then(
      () => void running.delete(ended),
      () => void running.delete(ended),
    );
    running.add(ended);
    return answer;
  };
  const writer: CatalogWriter = {
    read: () => admit(() => catalog.read()),
    status: (id, payload) => admit(() => catalog.status(id, payload)),
    commit: (request: CommitRequest, hooks?: CommitHooks): Promise<CommitAnswer> =>
      admit(() => catalog.commit(request, hooks)),
  };
  const end = async () => {
    isOpen = false;
    await Promise.all(running);
  };
  return { writer, end };
}

/** What a test gives a site's catalog beside the site: shorter budgets, a process of its own. */
export interface SiteCatalogInternals extends CatalogInternals {
  budgets?: Partial<Budgets>;
}

/** The catalog of `site`, in the store its settings name. */
export function openSiteCatalog(site: CatalogSite, { budgets, ...internals }: SiteCatalogInternals = {}): SiteCatalog {
  const scope = { org: site.org, site: site.id };
  const options = { store: site.store, scope, ...(budgets ? { budgets } : {}) };
  const catalog = openCatalog(options, internals);
  const leased = async <T>(founding: () => void, work: (writer: CatalogWriter) => Promise<T>): Promise<T> => {
    await requireBinding(site);
    const { writer, end } = writerOf(openCatalog({ ...options, founding }, internals));
    try {
      return await work(writer);
    } finally {
      await end();
    }
  };
  return {
    read: () => whileThere(site, () => catalog.read()),
    status: (id, payload) => whileThere(site, () => catalog.status(id, payload)),
    itemAfter: (id, seq) => whileThere(site, () => catalog.itemAfter(id, seq)),
    write: (work) =>
      withStateLease(
        site,
        'media catalog',
        () => new Date(),
        (db) => leased(() => recordFounding(db, site.storageTarget), work),
      ),
  };
}
