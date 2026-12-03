// Every write to a server's sites and to its server file goes through here (core's
// sites.update, the admin, an operator's script): the changed entries are put in
// place among the stored ones, the whole configuration is validated by the loader
// every command uses (src/sites/config.ts, credential-variable rules included),
// the changed sources' settings by their plugins (src/sites/source-settings.ts),
// and the store applies the change only if neither the sites nor the server file
// changed since that validation (src/sites/server-file.ts). Another site's change
// in between makes it validate again; a change to the same site is a conflict.
import path from 'node:path';

import type { Env } from '@foliwake/release-formats/brand';
import { loadRegistry } from '../sources/registry.js';
import { ConfigError, parseProjectConfig } from './config.js';
import { notifySiteChange } from './notify.js';
import { readServerFile, replaceServerFile, serverFileRevision } from './server-file.js';
import { sourceSettingsProblems } from './source-settings.js';
import { serverSettingsOf } from './stored-project.js';
import type { JsonObject, SiteAction, SiteStore, SiteWrite, StoredSite } from './store/types.js';

/** A refusal of a write, by code: SITE_CONFLICT, SITE_EXISTS, SITE_UNKNOWN, SITE_ID_MISMATCH, SITE_ORG_UNKNOWN, SETTINGS_CONFLICT. */
export class SiteWriteError extends Error {
  constructor(
    readonly code: 'SITE_CONFLICT' | 'SITE_EXISTS' | 'SITE_UNKNOWN' | 'SITE_ID_MISMATCH' | 'SITE_ORG_UNKNOWN' | 'SETTINGS_CONFLICT',
    message: string,
    readonly site: string,
    readonly currentRevision: number | null,
  ) {
    super(message);
    this.name = 'SiteWriteError';
  }
}

const MAX_ATTEMPTS = 5;

function refusalOf(write: SiteWrite, current: StoredSite | undefined): SiteWriteError | null {
  if (write.entry.id !== write.id) return new SiteWriteError('SITE_ID_MISMATCH', `the entry of site ${write.id} names id ${JSON.stringify(write.entry.id)}; a site id never changes`, write.id, current?.revision ?? null);
  if ('absent' in write.expect) return current ? new SiteWriteError('SITE_EXISTS', `site ${write.id} exists already`, write.id, current.revision) : null;
  if (!current) return new SiteWriteError('SITE_UNKNOWN', `there is no site ${write.id}`, write.id, null);
  if (current.revision !== write.expect.revision) return new SiteWriteError('SITE_CONFLICT', `site ${write.id} is at revision ${current.revision}, not ${write.expect.revision}: it changed since it was read`, write.id, current.revision);
  return null;
}

/** The stored entries with the writes in place (new sites last, in the order given). */
function candidateEntries(stored: readonly StoredSite[], writes: readonly SiteWrite[]): JsonObject[] {
  const byId = new Map(writes.map((write) => [write.id, write.entry]));
  const kept = stored.map((site) => byId.get(site.id) ?? site.entry);
  const added = writes.filter((write) => !stored.some((site) => site.id === write.id)).map((write) => write.entry);
  return [...kept, ...added];
}

async function validate(file: string, server: JsonObject, entries: JsonObject[], env: Env): Promise<void> {
  await parseProjectConfig({ raw: { ...serverSettingsOf(server), sites: entries }, file, env, allowNoSites: true });
}

export interface SiteWriteOptions {
  configFile: string;
  store: SiteStore;
  writes: readonly SiteWrite[];
  actor: string;
  action: SiteAction;
  env?: Env;
}

/**
 * Validates and applies the writes; their new revisions by site. Each write is `{ id, entry, expect }`:
 * `entry` exactly as a file's `sites[i]` (its `org` names the owning organisation, absent: 'default';
 * it must exist in the server's `organizations`, else SITE_ORG_UNKNOWN),
 * `expect: { absent: true }` to add a site, `{ revision }` to change one. ConfigError: refused by the rules.
 */
export async function writeSites({ configFile, store, writes, actor, action, env = process.env }: SiteWriteOptions): Promise<{ revision: number; sites: Record<string, number> }> {
  const file = path.resolve(configFile);
  const registry = await loadRegistry({ env });
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { revision, sites } = await store.list();
    for (const write of writes) {
      const refusal = refusalOf(write, sites.find((site) => site.id === write.id));
      if (refusal) throw refusal;
    }
    const server = readServerFile(file);
    const sourceProblems = writes.flatMap((write) => sourceSettingsProblems(write.entry, sites.find((site) => site.id === write.id)?.entry, registry, path.dirname(file)));
    if (sourceProblems.length) throw new ConfigError(file, sourceProblems);
    await validate(file, server.raw, candidateEntries(sites, writes), env);
    const result = await store.write(writes, { basedOn: revision, actor, action, unchanged: () => serverFileRevision(file) === server.revision });
    if (result.ok) {
      await notifySiteChange(store);
      return { revision: result.revision, sites: result.sites };
    }
    if (result.reason === 'organization') throw new SiteWriteError('SITE_ORG_UNKNOWN', `site ${result.site} names organisation ${JSON.stringify(result.org)}, which does not exist on this server`, result.site, null);
    // A conflict here means the site changed after the check above: the next attempt reports it.
  }
  const ids = writes.map((write) => write.id).join(', ');
  throw new SiteWriteError('SITE_CONFLICT', `the sites changed ${MAX_ATTEMPTS} times while ${ids} was validated; try again`, writes[0]?.id ?? '', null);
}

/**
 * Replaces the server file's settings (everything but the sites) with those of `next`, validated with
 * the stored sites, when the file is still at `expectedFileRevision` and the store at `basedOn`
 * (the revisions the caller read). SETTINGS_CONFLICT otherwise; the store revision moves on success.
 */
export async function writeServerSettings({ configFile, store, next, expectedFileRevision, basedOn, env = process.env }: { configFile: string; store: SiteStore; next: JsonObject; expectedFileRevision: string; basedOn: number; env?: Env }): Promise<{ revision: number }> {
  const file = path.resolve(configFile);
  const conflict = () => new SiteWriteError('SETTINGS_CONFLICT', 'the configuration changed since it was read', '', null);
  const { revision, sites } = await store.list();
  if (revision !== basedOn) throw conflict();
  const raw = { ...serverSettingsOf(next), siteStore: next.siteStore ?? { kind: 'sqlite' } };
  await validate(file, raw, sites.map((site) => site.entry), env);
  const result = await store.writeServerSettings(basedOn, () => {
    if (!replaceServerFile(file, raw, expectedFileRevision)) throw conflict();
  });
  if (!result.ok) throw conflict();
  await notifySiteChange(store);
  return { revision: result.revision };
}
