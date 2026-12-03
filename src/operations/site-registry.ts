// Where `sites.create` registers a site: the entry the
// `provisioning` template of the configuration file makes, added
// - on a server (`"siteStore"`): to the site database with `expect: absent`, through
//   the one validated write every site change uses (src/sites/site-writes.ts); the
//   services that follow the store are nudged and serve it without a restart;
// - in a project file (local projects): to the file's `sites`, by compare-and-swap on
//   the file's revision with the admin's writer, the whole file validated by the loader.
import path from 'node:path';

import type { Env } from '@foliwake/release-formats/brand';
import { readConfigFile, serializeConfig, writeConfigAtomic } from '../admin/config-file.js';
import { ApiError } from '../admin/errors.js';
import type { SiteRegistry } from '../core/runtime.js';
import { ConfigError, parseProjectConfig } from '../sites/config.js';
import { ProvisioningError, parseProvisioning, provisioningProblems, siteEntryOf } from '../sites/provisioning.js';
import { readServerFile } from '../sites/server-file.js';
import { SiteWriteError, writeSites } from '../sites/site-writes.js';
import { type SiteStoreSetting, openSiteStore } from '../sites/store/open.js';
import { releaseFolders } from './site-creation.js';
import { FileLockBusy, withFileLock } from '../shared/file-lock.js';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);

/** `changed`: called after a write, so the runtime reads the file again. */
export function fileSiteRegistry({ file, env = process.env, changed }: { file: string; env?: Env; changed: () => void }): SiteRegistry {
  async function current() {
    const snapshot = await readConfigFile(file);
    if (!snapshot.exists || snapshot.parseError || !isObject(snapshot.raw)) throw new ConfigError(file, [snapshot.parseError ?? 'the configuration file cannot be read']);
    return { snapshot, raw: snapshot.raw };
  }
  async function template() {
    const { raw } = await current();
    return raw.provisioning === undefined || provisioningProblems(raw.provisioning, raw.addresses !== undefined).length ? null : parseProvisioning(raw.provisioning);
  }
  const sitesOf = (raw: Json): Json[] => (Array.isArray(raw.sites) ? raw.sites.filter(isObject) : []);

  return {
    async enabled() {
      return (await template()) !== null;
    },
    async createsBuckets() {
      return (await template())?.storage.createBucket ?? false;
    },
    async entryFor(request) {
      const provisioning = await template();
      if (!provisioning) throw new ProvisioningError('SITES_CREATE_UNAVAILABLE', 'no provisioning template');
      return siteEntryOf(provisioning, request);
    },
    async registered(siteId) {
      return sitesOf((await current()).raw).find((site) => site.id === siteId) ?? null;
    },
    async register(entry, claim) {
      return oneAtATime(file, entry, () => fileRegister(entry, claim));
    },
  };

  async function fileRegister(entry: Json, claim: (folders: { stateDir: string; codeRoot: string }) => Promise<string>): Promise<void> {
    // One more read on a lost race: an admin edit or another create between our read and our write.
    for (let attempt = 0; ; attempt++) {
      const { snapshot, raw } = await current();
      if (sitesOf(raw).some((site) => site.id === entry.id)) throw new ProvisioningError('SITE_EXISTS', `site ${String(entry.id)} is registered`);
      const candidate = { ...raw, sites: [...sitesOf(raw), entry] };
      let project;
      try {
        project = await parseProjectConfig({ raw: candidate, file, env });
      } catch (error) {
        if (error instanceof ConfigError) throw new ProvisioningError('SITE_CONFIG_REFUSED', error.problems.join('; '));
        throw error;
      }
      const site = project.sites.get(String(entry.id));
      if (!site) throw new Error('the registered entry did not resolve');
      const token = await claim({ stateDir: site.stateDir, codeRoot: site.codeRoot });
      try {
        await writeConfigAtomic(file, serializeConfig(candidate), { expectedRevision: snapshot.revision });
        changed();
        return;
      } catch (error) {
        if (error instanceof ApiError && error.code === 'CONFIG_CONFLICT' && attempt === 0) continue;
        await releaseFolders({ stateDir: site.stateDir }, token); // not registered: our mark goes, nobody else's
        if (error instanceof ApiError && error.code === 'CONFIG_CONFLICT') throw new ProvisioningError('SITE_CONFIG_CONFLICT', 'the configuration changed twice while the site was added');
        throw error;
      }
    }
  }
}

/**
 * Registrations of one site id, one at a time, across processes: the check that the id is free, the
 * folders' mark, the write and the release of a refused one. A second identical request then finds
 * the site registered and touches nothing of the first.
 */
async function oneAtATime<T>(file: string, entry: Json, fn: () => Promise<T>): Promise<T> {
  const lock = path.join(path.dirname(path.resolve(file)), `.${path.basename(file)}.register-${String(entry.id)}.lock`);
  return withFileLock(lock, fn, { waitMs: 30_000 }).catch((error: unknown) => {
    throw error instanceof FileLockBusy ? new ProvisioningError('SITE_CREATION_BUSY', `a registration of ${String(entry.id)} is running`) : error;
  });
}

/** The site database of a server configuration (`siteStore`): sites.create's registry there. */
export function storeSiteRegistry({ file, setting, env = process.env }: { file: string; setting: SiteStoreSetting; env?: Env }): SiteRegistry {
  const template = () => {
    const { raw } = readServerFile(file);
    return raw.provisioning === undefined || provisioningProblems(raw.provisioning, raw.addresses !== undefined).length ? null : parseProvisioning(raw.provisioning);
  };
  const store = () => openSiteStore(setting);
  return {
    async enabled() {
      return template() !== null;
    },
    async createsBuckets() {
      return template()?.storage.createBucket ?? false;
    },
    async entryFor(request) {
      const provisioning = template();
      if (!provisioning) throw new ProvisioningError('SITES_CREATE_UNAVAILABLE', 'no provisioning template');
      return siteEntryOf(provisioning, request);
    },
    async registered(siteId) {
      return (await store().get(siteId))?.entry ?? null;
    },
    async register(entry, claim, actor = 'operator:cli') {
      return oneAtATime(file, entry, () => storeRegister(entry, claim, actor));
    },
  };

  async function storeRegister(entry: Json, claim: (folders: { stateDir: string; codeRoot: string }) => Promise<string>, actor: string): Promise<void> {
    const id = String(entry.id);
    if (await store().get(id)) throw new ProvisioningError('SITE_EXISTS', `site ${id} is stored`);
    // The folders the entry names, resolved as the loader resolves them (against the server file's folder).
    const dir = path.dirname(path.resolve(file));
    const code = isObject(entry.code) ? String(entry.code.root) : '';
    const folders = { stateDir: path.resolve(dir, String(entry.stateDir)), codeRoot: path.resolve(dir, code) };
    const token = await claim(folders);
    try {
      await writeSites({ configFile: file, store: store(), writes: [{ id, entry, expect: { absent: true } }], actor, action: 'create', env });
    } catch (error) {
      await releaseFolders(folders, token); // not registered: our mark goes, nobody else's
      if (error instanceof SiteWriteError) {
        if (error.code === 'SITE_EXISTS') throw new ProvisioningError('SITE_EXISTS', error.message);
        if (error.code === 'SITE_ORG_UNKNOWN') throw new ProvisioningError('SITE_ORG_UNKNOWN', error.message);
        throw new ProvisioningError('SITE_CONFIG_CONFLICT', error.message);
      }
      if (error instanceof ConfigError) throw new ProvisioningError('SITE_CONFIG_REFUSED', error.problems.join('; '));
      throw error;
    }
  }
}
