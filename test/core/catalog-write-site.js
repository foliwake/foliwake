// The media catalog of a site as the write-fence tests use it (catalog-write-fence.test.js): the site as its settings
// name it at one moment, a catalog opened on it as a process of its own, and stores that hold one write back.
import { newCatalogProcess } from '../../dist/catalog/journal/catalog.js';
import { openSiteCatalog } from '../../dist/catalog/index.js';
import { entryTargetOf } from '../../dist/core/sources/site-entry.js';
import { openStore } from '../../dist/store/index.js';
import { delegate } from '../catalog/journal-helpers.js';
import { withCore } from './storage-move-site.js';

/** The site as its settings name it now; one kept over a storage move is what a stale process has. */
export async function catalogSiteOf(file, id) {
  const settings = await withCore(file, (_core, runtime) => runtime.siteSettings(id));
  const { stateDir, dbPath, storageTarget } = settings;
  const entryTarget = () => withCore(file, (_core, runtime) => entryTargetOf(runtime, id));
  const store = openStore(settings.store);
  return { org: settings.org ?? 'default', id, store, storageTarget, entryTarget, stateDir, dbPath };
}

export const scopeOf = (site) => ({ org: site.org, site: site.id });

/** The catalog of `site` in a process of its own. */
export const freshCatalog = (site, internals = {}) =>
  openSiteCatalog(site, { process: newCatalogProcess(), ...internals });

/**
 * A view of the site's store that holds the first write of `key` back: `reached` resolves when the write is sent,
 * `land()` applies it to the store itself.
 */
export function heldWrite(site, key) {
  const { store } = site;
  let sent;
  let release;
  const reached = new Promise((resolve) => (sent = resolve));
  const gate = new Promise((resolve) => (release = resolve));
  let landed = null;
  // Without the caller's options (`count` arguments are the request's own): its deadline does not end a request that
  // left.
  const holding =
    (name, count) =>
    async (...args) => {
      if (args[0] !== key || landed !== null) return store[name](...args);
      landed = gate.then(() => store[name](...args.slice(0, count)));
      sent();
      return landed;
    };
  const [putCreateOnly, putIfMatch] = [holding('putCreateOnly', 3), holding('putIfMatch', 4)];
  const land = async () => {
    release();
    return landed;
  };
  return { site: { ...site, store: { ...delegate(store), putCreateOnly, putIfMatch } }, reached, land };
}
