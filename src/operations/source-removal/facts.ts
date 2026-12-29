// What a removal of a source looks at. Nothing is written here. The removal reads it under the site's state lease:
// every publication and preview of the site holds that lease too, so nothing of this moves until the mark is written.
import type { DatabaseSync } from 'node:sqlite';

import { readChannelEntries } from '../../collections/channel-marks.js';
import { readCodeCollections } from '../../collections/code-configs.js';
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
import { lostRetirement } from '../../sources/retirement.js';
import { FINISHED } from '../../sources/snapshot-uses.js';
import { sourceBusy } from '../../sources/sync-wait.js';
import type { Store } from '../../store/types.js';
import { connectionsTo, unfinishedCommands } from './integration-use.js';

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
  /** What a release says was removed before, and this state database does not know; null: nothing. */
  lost: ReturnType<typeof lostRetirement>;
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
  /** The connections of the editor integration that name it. */
  connections: string[];
  /** The collections of the live code that read a table of it. */
  collections: string[];
}

function unfinishedWork(db: DatabaseSync, { id }: CredentialedSite, source: string): string[] {
  const intents = hasTable(db, 'operations') ? db.prepare('SELECT kind, state FROM operations').all() : [];
  const open = intents.filter((row) => !FINISHED.has(String(row.state))).map((row) => String(row.kind));
  const query = "SELECT kind FROM core_operations WHERE site = ? AND state IN ('queued', 'running', 'unknown')";
  const accepted = hasTable(db, 'core_operations') ? db.prepare(query).all(id) : [];
  const syncs = sourceBusy(db, id, source) ? ['sync'] : [];
  return [...new Set([...open, ...accepted.map((row) => String(row.kind)), ...syncs])].sort();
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
  };
}

/** `read`: the published releases, read before the lease. Throws what checkIdentity() refuses. */
export async function removalFacts(
  job: RemovalJob,
  db: DatabaseSync,
  read: PublishedPages | null,
): Promise<RemovalFacts> {
  const settings = await job.settings();
  // The list of the job may still have the source, also a retired one: what is checked here is the history.
  const { state, verified } = checkIdentity(db, job.site.id, read, [], { marking: true });
  const retired = state.retired.find((row) => row.source === job.source) ?? null;
  const entry = settings.sources.find((one) => one.id === job.source) ?? null;
  const bound = state.sourceIds.find((row) => row.source === job.source);
  const gone = new Set([job.source, ...state.retired.map((row) => row.source)]);
  return {
    site: job.site.id,
    source: job.source,
    plugin: retired?.plugin ?? entry?.plugin ?? bound?.plugin ?? '',
    entry,
    settings,
    retired,
    lost: lostRetirement(read?.releases ?? [], state.retired),
    remaining: settings.sources.filter((one) => !gone.has(one.id)),
    verified,
    ...(await channelFacts(job, state)),
    unfinished: [...unfinishedWork(db, job.site, job.source), ...(await unfinishedCommands(job.site, job.now()))],
    connections: await connectionsTo(job.site, job.source),
  };
}
