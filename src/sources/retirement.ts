// A source taken out of a site for good (`foliwake source remove`): the mark in the state database, and the evidence
// of it in the releases made afterwards.
//
// Retired, not deleted: the source's rows in the ledger and its bindings stay, so its page IDs are never used again
// and a rollback to a release with its pages finds their owner. From the mark on every reader treats the source as
// absent, also while the settings still name it (src/sites/retired-sources.ts), and work that began before it is
// refused under the state lease (identity.ts verifyIdentity, src/publish/retired-pages.ts).
//
// The settings, the state database and the bucket are backed up apart. So that an older copy of one of them brings
// nothing back in silence, every release made after a retirement names it in its provenance record
// (`retired_sources`), and a database that does not know it is refused.
//
// An engine from before retirements knows none of this. It checks the plugin a bound source was accepted with, so
// the mark changes that one word too: such an engine refuses to sync, preview and publish while the settings still
// name the source (SOURCE_BOUND_PLUGIN_CHANGED), and once they do not (SOURCE_BOUND_ID_REMOVED). Delivery goes on.
import type { DatabaseSync } from 'node:sqlite';

import { inTransaction } from '../shared/sqlite-transaction.js';
import { retiredSourceProblems } from './bound-sources.js';
import type { SourceConfig } from './config.js';
import { hasTable, integer, isRecord, readRetiredSources } from './identity-read.js';
import type { RetiredSource } from './identity-schema.js';
import type { ReleaseObservation } from './provenance.js';
import { SourceError } from './source-error.js';
import { openStateReadOnly } from './state-db.js';

/** What an engine from before retirements finds in the place of the plugin's ID. */
const fencedPlugin = (plugin: string): string => `${plugin} (retired)`;

/** The retired sources of a site, read without writing anything; none when there is no state database yet. */
export async function readRetiredFile(dbPath: string, site: string): Promise<RetiredSource[]> {
  const db = await openStateReadOnly(dbPath);
  if (!db) return [];
  try {
    return readRetiredSources(db, site);
  } finally {
    db.close();
  }
}

export interface Retirement {
  source: string;
  plugin: string;
  by: string;
}

/**
 * Marks the source, in one transaction; the identity tables exist and the caller holds the state lease. The mark is
 * written once: a second call answers the first one's.
 */
export function retireSource(db: DatabaseSync, site: string, retirement: Retirement, now: () => Date): RetiredSource {
  return inTransaction(db, () => {
    const known = readRetiredSources(db, site);
    const existing = known.find((row) => row.source === retirement.source);
    if (existing) return existing;
    const version = Math.max(0, ...known.map((row) => row.version)) + 1;
    const { source, plugin, by } = retirement;
    const at = now().toISOString();
    db.prepare(
      'INSERT INTO retired_sources (site, source, plugin, version, retired_at, retired_by) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(site, source, plugin, version, at, by);
    db.prepare(
      'INSERT INTO source_ids (site, source, plugin, binding, created_at) VALUES (?, ?, ?, NULL, ?) ' +
        'ON CONFLICT(site, source) DO UPDATE SET plugin = excluded.plugin',
    ).run(site, source, fencedPlugin(plugin), at);
    return { source, plugin, version, retired_at: at, retired_by: by, checked_preview: null };
  });
}

/** Notes the preview that was found to hold exactly the pages of the other sources. */
export function notePreviewChecked(db: DatabaseSync, site: string, source: string, preview: string): void {
  db.prepare('UPDATE retired_sources SET checked_preview = ? WHERE site = ? AND source = ?').run(preview, site, source);
}

/** Throws when work goes on with a source that is retired, or without the ledger the site has. */
export function refuseRetired(
  retired: readonly RetiredSource[],
  sources: readonly Pick<SourceConfig, 'id' | 'plugin'>[],
): void {
  const problems = retiredSourceProblems(retired, sources);
  if (problems.length === 0) return;
  const message = `${problems.map((problem) => problem.message).join(' ')} Nothing was changed.`;
  throw new SourceError(problems[0].code, message, message);
}

/** The pages whose IDs a retired source owns → that source. */
export function retiredPages(db: DatabaseSync, site: string): Map<string, string> {
  if (!hasTable(db, 'retired_sources')) return new Map();
  const query =
    'SELECT l.page_id, l.owner FROM page_ledger l JOIN retired_sources r ON r.site = l.site AND r.source = l.owner ' +
    'WHERE l.site = ?';
  const rows = db.prepare(query).all(site);
  return new Map(rows.map((row) => [String(row.page_id), String(row.owner)]));
}

/** What a provenance record says of the retirements before its release; nothing on a site without any. */
export function retirementEvidence(db: DatabaseSync, site: string): { retired_sources?: Record<string, number> } {
  const retired = readRetiredSources(db, site);
  if (retired.length === 0) return {};
  return { retired_sources: Object.fromEntries(retired.map((row) => [row.source, row.version])) };
}

function namedIn(release: ReleaseObservation): Array<[string, number]> {
  const record = release.provenance;
  if (!isRecord(record) || !isRecord(record.retired_sources)) return [];
  return Object.entries(record.retired_sources).map(([source, version]) => [source, integer(version) ?? 0]);
}

/** The retirements a release was made after and this database does not know, by source; the first such release. */
export function lostRetirement(
  releases: readonly ReleaseObservation[],
  retired: readonly RetiredSource[],
): { release: ReleaseObservation; sources: string[] } | null {
  const versions = new Map(retired.map((row) => [row.source, row.version]));
  for (const release of releases) {
    const lost = namedIn(release).filter(([source, version]) => (versions.get(source) ?? 0) < version);
    if (lost.length > 0) return { release, sources: lost.map(([source]) => source) };
  }
  return null;
}

/** What to say of it: which release, which sources, and the way out. */
export function lostRetirementText({ release, sources }: NonNullable<ReturnType<typeof lostRetirement>>): string {
  const names = sources.map((source) => `"${source}"`).join(', ');
  const commands = sources.map((source) => `\`foliwake source remove ${source}\``).join(', then ');
  return (
    `${release.channel} release ${release.site_release} was made after source ${names} had been removed for good, ` +
    'and this state database does not know that: it was restored from an older copy. The source does not come back ' +
    `by itself. Run ${commands} again, or restore the newest backup of this state database.`
  );
}

/** Throws when this database lost a retirement: going on would bring the source back. */
export function refuseLostRetirement(releases: readonly ReleaseObservation[], retired: readonly RetiredSource[]): void {
  const lost = lostRetirement(releases, retired);
  if (lost === null) return;
  const blocked =
    'All preview and publish operations of this site are blocked until then; delivery keeps working; nothing was ' +
    'changed.';
  const message = `${lostRetirementText(lost)} ${blocked}`;
  throw new SourceError('SOURCE_RETIREMENT_LOST', message, message);
}
