// The media catalog of a site, and the one way the engine writes it (docs/contracts/media-catalog.md §2.4). A write
// runs inside the site's state lease with the site's binding checked there, like every other writer of the site's
// storage, so it and the switch of a storage move exclude each other:
//   the write first   the move's guard, under the same lease, finds the journal and the move fails (STORAGE_MOVE_CATALOG);
//   the switch first  the state binding names the new storage, and the write is refused (STORAGE_MOVED).
// `commit` exists only for the writer that `write` hands to its work, and only while that work runs: the journal's own
// `openCatalog` is not exported by this module's index, and test/catalog/write-fence.test.js holds every other source
// file to it.
//
// A write the store has not answered may still land after the lease is given back. The journal makes that harmless: a
// root is only ever written after genesis is known to be stored, and the guard sees genesis; an opening or genesis that
// lands late belongs to no journal, since a move never copies a key of the catalog (operations/storage-move/records.ts).
import { SiteBindingError, readStateBinding } from '../sites/binding-records.js';
import { guardStateBinding } from '../sites/binding-guard.js';
import { withStateLease } from '../sources/snapshots.js';
import type { Digest } from '../shared/canonical.js';
import type { Store } from '../store/types.js';
import { CatalogError } from './errors.js';
import type { CommitAnswer } from './journal/answers.js';
import type { CommitRequest } from './journal/admission.js';
import { type Catalog, type CatalogInternals, type CatalogRead, openCatalog } from './journal/catalog.js';
import type { Budgets } from './journal/clock.js';
import type { RequestStatus } from './journal/status.js';

/** The site a catalog belongs to: whose files it names, the store they are in, and the state its lease is in. */
export interface CatalogSite {
  org: string;
  id: string;
  store: Store;
  /** The storage these settings name; the state binding must name the same. */
  storageTarget: string;
  stateDir: string;
  dbPath: string;
  lockWaitMs?: number | undefined;
}

/** What the work of one write may do: read the catalog and commit to it, with nobody else writing the site. */
export interface CatalogWriter {
  read(): Promise<CatalogRead>;
  commit(request: CommitRequest): Promise<CommitAnswer>;
}

export interface SiteCatalog {
  read(): Promise<CatalogRead>;
  status(id: string, payload: Digest | null): Promise<RequestStatus>;
  /** Runs `work` under the site's state lease, its binding checked first: the only way to a commit. */
  write<T>(work: (writer: CatalogWriter) => Promise<T>): Promise<T>;
}

const NOT_BOUND = 'The state of this site is not bound to its storage yet; its first release binds it.';
const MOVED = "The site's storage moved; nothing was written. Send the same request again.";

/** Refuses a write of settings that name other storage than the site's state is bound to; called inside the lease. */
async function requireBinding(site: CatalogSite): Promise<void> {
  if ((await readStateBinding(site.stateDir)) === null) throw new SiteBindingError('SITE_NOT_ADOPTED', NOT_BOUND);
  try {
    await guardStateBinding(site);
  } catch (error) {
    if (!(error instanceof SiteBindingError)) throw error;
    throw new CatalogError('STORAGE_MOVED', MOVED, { submitted: false });
  }
}

/** A writer that ends with its work: one kept longer cannot commit outside the lease. */
function writerOf(catalog: Catalog): { writer: CatalogWriter; end: () => void } {
  let isOpen = true;
  const requireOpen = () => {
    if (!isOpen) throw new TypeError('This catalog writer has ended: its site lease was given back.');
  };
  const writer: CatalogWriter = {
    read: async () => {
      requireOpen();
      return catalog.read();
    },
    commit: async (request) => {
      requireOpen();
      return catalog.commit(request);
    },
  };
  const end = () => {
    isOpen = false;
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
  const catalog = openCatalog({ store: site.store, scope, ...(budgets ? { budgets } : {}) }, internals);
  const leased = async <T>(work: (writer: CatalogWriter) => Promise<T>): Promise<T> => {
    await requireBinding(site);
    const { writer, end } = writerOf(catalog);
    try {
      return await work(writer);
    } finally {
      end();
    }
  };
  return {
    read: () => catalog.read(),
    status: (id, payload) => catalog.status(id, payload),
    write: (work) =>
      withStateLease(
        site,
        'media catalog',
        () => new Date(),
        () => leased(work),
      ),
  };
}
