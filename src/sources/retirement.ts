// A source taken out of a site for good (core `sources.remove`): the mark in the state database, and the evidence
// of it in the releases made afterwards.
//
// Retired, not deleted: the source's rows in the ledger and its bindings stay, so its page IDs are never used again
// and a rollback to a release with its pages finds their owner. From the mark on every reader treats the source as
// absent, also while the settings still name it (src/sites/retired-sources.ts), and work that began before it is
// refused under the state lease (identity.ts verifyIdentity, src/publish/retired-pages.ts).
//
// The settings, the state database and the bucket are backed up apart. So that an older copy of one of them brings
// nothing back in silence, every release names all sources retired before it in its provenance record
// (`retired_sources`). No verification passes a release that names one this database does not know (identity.ts), and a
// removal then writes back all of them at once, by the whole history. So a database knows what the releases it has
// passed say, and a preview was made after a retirement exactly when it names the source.
import type { DatabaseSync } from 'node:sqlite';

import { inTransaction } from '../shared/sqlite-transaction.js';
import { REMOVAL, boundSourceError, retiredSourceProblems } from './bound-sources.js';
import type { SourceConfig } from './config.js';
import { hasTable, isRecord, readRetiredSources } from './identity-read.js';
import type { RetiredSource } from './identity-schema.js';
import type { ReleaseObservation } from './provenance.js';
import { SourceError } from './source-error.js';
import { openStateReadOnly } from './state-db.js';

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
    const existing = readRetiredSources(db, site).find((row) => row.source === retirement.source);
    if (existing) return existing;
    const { source, plugin, by } = retirement;
    const at = now().toISOString();
    db.prepare('INSERT INTO retired_sources (site, source, plugin, retired_at, retired_by) VALUES (?, ?, ?, ?, ?)').run(
      site,
      source,
      plugin,
      at,
      by,
    );
    return { source, plugin, retired_at: at, retired_by: by, checked_preview: null };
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
  throw boundSourceError(problems);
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
export function retirementEvidence(db: DatabaseSync, site: string): { retired_sources?: string[] } {
  const sources = readRetiredSources(db, site).map((row) => row.source);
  return sources.length === 0 ? {} : { retired_sources: sources.sort() };
}

/** The sources a provenance record names as retired before its release. */
export function retiredBefore(provenance: unknown): string[] {
  const named = isRecord(provenance) ? provenance.retired_sources : null;
  return Array.isArray(named) ? named.filter((source) => typeof source === 'string') : [];
}

/** Retirements that releases of the site name and this database does not know. */
export interface LostRetirements {
  sources: string[];
  /** The first release that names one. */
  release: Pick<ReleaseObservation, 'channel' | 'site_release'>;
}

export function lostRetirements(
  releases: readonly ReleaseObservation[],
  retired: readonly RetiredSource[],
): LostRetirements | null {
  const known = new Set(retired.map((row) => row.source));
  const lostIn = ({ provenance }: ReleaseObservation) => retiredBefore(provenance).filter((one) => !known.has(one));
  const release = releases.find((one) => lostIn(one).length > 0);
  return release ? { release, sources: [...new Set(releases.flatMap(lostIn))].sort() } : null;
}

/** What to say of them: which sources, a release that names one, and the way out. */
export function lostRetirementText({ release, sources }: LostRetirements): string {
  const names = sources.map((source) => `"${source}"`).join(', ');
  return (
    `Releases of this site (${release.channel} release ${release.site_release}) were made after source ${names} had ` +
    'been removed for good, and this state database does not know that: it was restored from an older copy. The ' +
    `source does not come back by itself. Remove ${names} again (${REMOVAL}): that writes back every removal the releases ` +
    'name. Or restore the newest backup of this state database.'
  );
}

/** Throws when this database lost a retirement: going on would bring the source back. */
export function refuseLostRetirement(releases: readonly ReleaseObservation[], retired: readonly RetiredSource[]): void {
  const lost = lostRetirements(releases, retired);
  if (lost === null) return;
  const blocked =
    'All preview and publish operations of this site are blocked until then; delivery keeps working; nothing was ' +
    'changed.';
  const message = `${lostRetirementText(lost)} ${blocked}`;
  throw new SourceError('SOURCE_RETIREMENT_LOST', message, message);
}
