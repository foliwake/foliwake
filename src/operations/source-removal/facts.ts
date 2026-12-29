// What a removal of a source looks at. Nothing is written here. The removal reads it under the site's state lease:
// every publication and preview of the site holds that lease too, so nothing of this moves until the mark is written.
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { readChannelEntries } from '../../collections/channel-marks.js';
import { readCodeCollections } from '../../collections/code-configs.js';
import { TERMINAL_STATES } from '../../integration/store.js';
import { readCodeSiteConfig } from '../../publish/code-artifact.js';
import { isPendingCode } from '../../publish/pending-code.js';
import {
  type CodeReleaseId,
  PREVIEW_PREFIX,
  type SiteReleaseId,
  siteReleaseKey,
  trustRecord,
} from '../../publish/records.js';
import type { CredentialedSite } from '../../sites/config.js';
import {
  type IdentityState,
  type PublishedPages,
  type PublishedPagesReader,
  type RetiredSource,
  checkIdentity,
} from '../../sources/identity.js';
import { hasTable } from '../../sources/identity-read.js';
import { provenanceIdentity } from '../../sources/provenance.js';
import { type LostRetirements, lostRetirements } from '../../sources/retirement.js';
import { FINISHED } from '../../sources/snapshot-uses.js';
import { readingState } from '../../sources/state-db.js';
import { sourceBusy } from '../../sources/sync-wait.js';
import type { Store } from '../../store/types.js';

/** One source as the settings have it now. */
export interface ListedSource {
  id: string;
  plugin: string;
  enabled: boolean;
}

/** The settings of the site, read again each time. */
export interface SettingsNow {
  revision: string;
  sources: ListedSource[];
}

export interface RemovalJob {
  site: CredentialedSite;
  store: Store;
  /** The source to take out. */
  source: string;
  publishedPages: PublishedPagesReader;
  settings: () => Promise<SettingsNow>;
  now: () => Date;
}

export interface PageRef {
  id: string;
  path: string;
}

export interface RemovalFacts {
  site: string;
  source: string;
  /** The plugin of the source: of its entry, else the one it was bound with. */
  plugin: string;
  /** Its entry in the settings; null: they do not name it. */
  entry: ListedSource | null;
  settings: SettingsNow;
  retired: RetiredSource | null;
  /**
   * Removals that checked releases of the site name and this database lost; null: none. Then the removal only writes
   * all of them back, whichever source it was asked for.
   */
  lost: LostRetirements | null;
  /** Their plugins. */
  plugins: Record<string, string>;
  /** The sources that stay, without those taken out before. */
  remaining: ListedSource[];
  /** The published releases were read completely. */
  verified: boolean;
  /** Its pages now live, and those only in the preview. */
  live: PageRef[];
  previewOnly: PageRef[];
  /** Every page ID it owns. */
  owned: number;
  preview: SiteReleaseId | null;
  /** The preview holds new code that is not live. */
  codeWaits: boolean;
  /** Work of the site that has not finished, by kind. */
  unfinished: string[];
  /** The commands of the editor integration that are not at their end, by kind. */
  commands: string[];
  /** The collections of the live code that read a table of it. */
  collections: string[];
  readsRedirects: boolean;
}

function unfinishedWork(db: DatabaseSync, { id }: CredentialedSite, source: string): string[] {
  const intents = hasTable(db, 'operations') ? db.prepare('SELECT kind, state FROM operations').all() : [];
  const open = intents.filter((row) => !FINISHED.has(String(row.state))).map((row) => String(row.kind));
  const query = "SELECT kind FROM core_operations WHERE site = ? AND state IN ('queued', 'running', 'unknown')";
  const accepted = hasTable(db, 'core_operations') ? db.prepare(query).all(id) : [];
  const syncs = sourceBusy(db, id, source) ? ['sync'] : [];
  return [...new Set([...open, ...accepted.map((row) => String(row.kind)), ...syncs])].sort();
}

/** Of any age: a command that stopped halfway goes on when its integration starts again. */
async function unfinishedCommands({ stateDir }: CredentialedSite): Promise<string[]> {
  const ends: ReadonlySet<string> = TERMINAL_STATES;
  return readingState(path.join(stateDir, 'integration.db'), async (db) => {
    const rows = hasTable(db, 'commands') ? db.prepare('SELECT DISTINCT kind, state FROM commands').all() : [];
    return [...new Set(rows.filter((row) => !ends.has(String(row.state))).map((row) => String(row.kind)))].sort();
  });
}

async function isCodeWaiting(store: Store, preview: string | null, liveCode: string | null): Promise<boolean> {
  if (preview === null || liveCode === null) return false;
  const object = await store.get(siteReleaseKey(preview as SiteReleaseId, PREVIEW_PREFIX));
  if (object.status !== 'ok') throw new Error(`the record of preview ${preview} cannot be read`);
  const release = trustRecord('site-release', JSON.parse(object.body.toString('utf8')));
  return isPendingCode(release, liveCode as CodeReleaseId);
}

async function readingCollections(job: RemovalJob, liveCode: string | null): Promise<string[]> {
  if (!job.site.collections || liveCode === null) return [];
  const code = await readCodeCollections(job.store, liveCode as CodeReleaseId);
  const reading = [...(code?.collections.entries() ?? [])].filter(([, one]) => one.from.source === job.source);
  return reading.map(([name]) => name).sort();
}

/** What the channels show of the source, and the code they name. */
async function channelFacts(job: RemovalJob, state: IdentityState) {
  const owned = new Set(state.ledger.filter((row) => row.owner === job.source).map((row) => row.page_id));
  const [live, preview] = [await readChannelEntries(job.store, 'live'), await readChannelEntries(job.store, 'preview')];
  const pagesOf = (channel: typeof live): PageRef[] =>
    (channel?.entries ?? [])
      .filter((one) => owned.has(one.page_id))
      .map((one) => ({ id: one.page_id, path: one.path }));
  const onLive = pagesOf(live);
  const liveIds = new Set(onLive.map((page) => page.id));
  return {
    live: onLive,
    previewOnly: pagesOf(preview).filter((page) => !liveIds.has(page.id)),
    owned: owned.size,
    preview: (preview?.siteRelease ?? null) as SiteReleaseId | null,
    codeWaits: await isCodeWaiting(job.store, preview?.siteRelease ?? null, live?.code ?? null),
    collections: await readingCollections(job, live?.code ?? null),
    readsRedirects: live?.code
      ? !!(await readCodeSiteConfig(job.store, live.code as CodeReleaseId)).redirects?.some(
          (r) => r.source === job.source,
        )
      : false,
  };
}

/**
 * The identity state and what it lost, by the whole history when anything was: only by releases whose record passed
 * every check, which a database without an identity of its own cannot make.
 */
async function identityFacts({ site, publishedPages }: RemovalJob, db: DatabaseSync, read: PublishedPages | null) {
  // The list of the job may still have the source, also a retired one: what is checked here is the history.
  const { state, verified } = checkIdentity(db, site.id, read, []);
  const isChecked = verified && provenanceIdentity(db, site.id) !== null;
  if (!isChecked || !lostRetirements(read?.releases ?? [], state.retired)) return { state, verified, lost: null };
  const whole = await publishedPages({ live: null, preview: null }).catch(() => null);
  if (!checkIdentity(db, site.id, whole, []).verified) return { state, verified: false, lost: null };
  return { state, verified, lost: lostRetirements(whole?.releases ?? [], state.retired) };
}

/** `read`: the published releases since the last verification. Throws what checkIdentity() refuses. */
export async function removalFacts(
  job: RemovalJob,
  db: DatabaseSync,
  read: PublishedPages | null,
): Promise<RemovalFacts> {
  const settings = await job.settings();
  const { state, verified, lost } = await identityFacts(job, db, read);
  const retired = state.retired.find((row) => row.source === job.source) ?? null;
  const entry = settings.sources.find((one) => one.id === job.source) ?? null;
  const gone = new Set([...state.retired.map((row) => row.source), ...(lost?.sources ?? [job.source])]);
  return {
    site: job.site.id,
    source: job.source,
    plugin: retired?.plugin ?? pluginOf(job.source, settings, state),
    entry,
    settings,
    retired,
    lost,
    plugins: Object.fromEntries((lost?.sources ?? []).map((id) => [id, pluginOf(id, settings, state)])),
    remaining: settings.sources.filter((one) => !gone.has(one.id)),
    verified,
    ...(await channelFacts(job, state)),
    unfinished: unfinishedWork(db, job.site, job.source),
    commands: await unfinishedCommands(job.site),
  };
}

/** The plugin of a source: of its entry, else the one it was bound with. */
function pluginOf(id: string, { sources }: SettingsNow, { sourceIds }: IdentityState): string {
  const entry = sources.find((one) => one.id === id);
  return entry?.plugin ?? sourceIds.find((row) => row.source === id)?.plugin ?? '';
}
