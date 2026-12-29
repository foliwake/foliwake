// The runtime the CLI gives core: the sites of its configuration, read when an
// operation needs them. On a server that keeps its sites in a database they are
// read again whenever the store's revision moved,
// so `api serve` sees a new or changed site without a restart.
import type { CoreRuntime, SiteRegistry } from '../core/index.js';
import { keptCheckoutOf } from '../core/runtime.js';
import { coreSiteOf, openStatusReaderOf } from '../operations/core-sites.js';
import type { ProjectConfig } from '../sites/config.js';
import { loadProject } from './config-file.js';
import { detailLog } from '../observability/logging.js';
import { storagePorts } from '../operations/storage-ports.js';

export interface CliRuntimeOptions {
  configFile: string | undefined;
  contentFolder: string | null;
  debug: boolean;
  /** The installation's storage on its own disk (`file:` endpoint; the one-port server's data folder), if any. */
  localStorageRoot?: string | null;
}

export function createCliRuntime(options: CliRuntimeOptions): CoreRuntime {
  const { configFile, contentFolder, debug } = options;
  let loaded: Promise<ProjectConfig> | undefined;
  const load = () => loadProject(configFile);
  const project = async (): Promise<ProjectConfig> => {
    const current = await (loaded ??= load());
    if (!current.siteStore) return current;
    const { openSiteStore } = await import('../sites/store/open.js');
    const { serverFileRevision } = await import('../sites/server-file.js');
    // The file too: a settings write replaces it before its revision commits (src/sites/watch.ts).
    if ((await openSiteStore(current.siteStore).revision()) === current.sitesRevision && serverFileRevision(current.file) === current.siteStore.fileRevision) return current;
    const again = load();
    loaded = again;
    return again;
  };
  const siteEntries: NonNullable<CoreRuntime['siteEntries']> = {
    available: async () => (await project()).siteStore !== null,
    get: async (siteId) => (await entries())?.get(siteId) ?? null,
    history: async (siteId, limit) => (await entries())?.history(siteId, limit) ?? [],
    update: async (siteId, entry, options) => {
      const own = await entries();
      if (!own) throw new Error('the sites of this configuration are in its file');
      return own.update(siteId, entry, options);
    },
    remove: async (siteId, options) => {
      const own = await entries();
      if (!own) throw new Error('the sites of this configuration are in its file');
      return own.remove!(siteId, options);
    },
  };
  async function entries() {
    const current = await project();
    if (!current.siteStore) return null;
    const { storeSiteEntries } = await import('../sites/store/entries.js');
    return storeSiteEntries({ configFile: current.file, setting: current.siteStore });
  }
  const siteRegistry = projectRegistry(project, () => (loaded = undefined));

  // The site entries of a project file (a server keeps them in its database: siteEntries).
  const siteEntryFile = projectSiteEntries(async () => (await project()).file, () => (loaded = undefined));

  const runtime: CoreRuntime = {
    contentFolder,
    siteRegistry,
    siteEntryFile,
    // --debug: this runtime's detail goes to stderr (src/observability/logging.ts, category ['foliwake', 'debug']).
    logDetail: detailLog(debug),
    async sites() {
      return [...(await project()).sites.values()].map((config) => coreSiteOf(config, contentFolder));
    },
    async siteSettings(siteId) {
      const site = (await project()).sites.get(siteId);
      if (!site) throw new Error(`site ${siteId} was not listed by this runtime`); // core asks only for sites it was given
      return site;
    },
    async openStatusReader(siteId) {
      const { selectSite } = await import('../sites/config.js');
      return openStatusReaderOf(selectSite(await project(), siteId));
    },
    async freshSiteSettings(siteId) {
      const { loadProjectConfig } = await import('../sites/config.js');
      try {
        const again = await loadProjectConfig({ file: (await project()).file });
        return again.sites.get(siteId) ?? null;
      } catch {
        return null;
      }
    },
    async openPublisher(siteId, { linkIntent, onProgress, initialize, checkout }) {
      const { selectSite } = await import('../sites/config.js');
      const { openSitePublisher } = await import('../operations/site-content.js');
      const config = { ...selectSite(await project(), siteId), ...keptCheckoutOf(checkout) };
      const { publisher } = await openSitePublisher({ contentRoot: config.contentRoot, sourceRoots: null, config, onProgress, intent: initialize ? 'init' : 'use', linkIntent: linkIntent ?? null });
      return publisher;
    },
    async runContent(siteId, request) {
      const { selectSite } = await import('../sites/config.js');
      const { runContentOperation } = await import('../operations/content-operation.js');
      return runContentOperation(selectSite(await project(), siteId), request);
    },
    async openBranches(siteId) {
      const { selectSite } = await import('../sites/config.js');
      const { openSiteContext } = await import('../operations/site-content.js');
      const ctx = await openSiteContext(selectSite(await project(), siteId));
      try {
        const branches = await ctx.openBranches({ requireBinding: true });
        const close = (): void => {
          branches.close();
          ctx.close();
        };
        return { recover: () => branches.recover(), resolve: (branch) => branches.resolve(branch), close };
      } catch (error) {
        ctx.close();
        throw error;
      }
    },
  };
  // Present on every CLI runtime; each call says whether this configuration keeps its sites in a database.
  const addressDefaults = async () => (await project()).addresses;
  return { ...runtime, siteEntries, addressDefaults, ...portsOf(project, options.localStorageRoot ?? null) };
}

/**
 * Where sites.create registers sites: the site database on a server (`siteStore`), the file of a
 * local project otherwise. Chosen per call: the file says which, and may change.
 */
function projectRegistry(project: () => Promise<ProjectConfig>, changed: () => void): SiteRegistry {
  let fileRegistry: SiteRegistry | undefined;
  const registry = async (): Promise<SiteRegistry> => {
    const current = await project();
    if (current.siteStore) {
      const { storeSiteRegistry } = await import('../operations/site-registry.js');
      return storeSiteRegistry({ file: current.file, setting: current.siteStore });
    }
    if (!fileRegistry) {
      const { fileSiteRegistry } = await import('../operations/site-registry.js');
      fileRegistry = fileSiteRegistry({ file: current.file, changed });
    }
    return fileRegistry;
  };
  return {
    enabled: async () => (await registry()).enabled(),
    createsBuckets: async () => (await registry()).createsBuckets(),
    entryFor: async (request) => (await registry()).entryFor(request),
    registered: async (siteId) => (await registry()).registered(siteId),
    register: async (entry, claim, actor) => (await registry()).register(entry, claim, actor),
  };
}

/** The storage-move ports over the project's file; a site's organisation from its settings. */
function portsOf(project: () => Promise<ProjectConfig>, localStorageRoot: string | null) {
  const file = async () => (await project()).file;
  const site = async (siteId: string) => {
    const found = (await project()).sites.get(siteId);
    if (!found) throw new Error(`site ${siteId} was not listed by this runtime`);
    return found;
  };
  return storagePorts(file, site, localStorageRoot);
}

/**
 * The site entries of a project file, written through the dashboard's checked path. What this runtime
 * writes is what it reads next (`written`: a long-lived runtime, `api serve` of a project file).
 */
function projectSiteEntries(
  file: () => Promise<string>,
  written: () => void,
): NonNullable<CoreRuntime['siteEntryFile']> {
  const entries = async () => {
    const { fileSiteEntries } = await import('../operations/site-entry-file.js');
    const at = await file();
    return fileSiteEntries(async () => at);
  };
  return {
    read: async (siteId) => (await entries()).read(siteId),
    write: async (siteId, entry, options) => {
      const answer = await (await entries()).write(siteId, entry, options);
      written();
      return answer;
    },
  };
}
