// Whether the identity state of a site (identity.ts) and a fresh read of its store agree. Nothing is written here: a
// plan of what would happen asks the same questions as the work that then writes (verifyIdentity()).
import type { DatabaseSync } from 'node:sqlite';

import { type SourceConfig, SourceError } from './config.js';
import { identityIn, publisherHasHistory } from './identity-read.js';
import type { IdentityState, PublishedPages } from './identity-schema.js';
import {
  type ProvenanceProblem,
  type ProvenanceProblemCode,
  checkProvenance,
  provenanceIdentity,
} from './provenance.js';
import { refuseRetired } from './retirement.js';

/** True when `read` is older than what the ledger already verified (a stale replica or cache). */
export function readIsStale(state: IdentityState, read: PublishedPages): boolean {
  for (const h of [read.heads.live, read.heads.preview]) {
    if (!h) continue;
    const known = state.heads.find((k) => k.channel === h.channel);
    if (known && h.generation < known.generation) return true;
  }
  for (const known of state.heads) if (!read.heads[known.channel]) return true; // a channel cannot disappear
  return false;
}

const LOST_RECORD =
  'If the provenance object, the transition marker or the manifest was lost or changed, restore it from a backup of ' +
  'the bucket. If a release never got a record (it was made by an older engine or another database after the ' +
  'transition), there is no automatic recovery yet. Do not write with older engine versions after the transition. ' +
  'Without a backup of the bucket, only new storage helps (foliwake site reset-storage). A site with a media catalog ' +
  'refuses that: it has no way out but a backup of the bucket.';

const REMEDIES: Readonly<Partial<Record<ProvenanceProblemCode, string>>> = {
  SOURCE_STATE_STALE: 'Restore the newest backup of this state database.',
  SOURCE_FOREIGN_STATE: "Use the site's own state database (one per site); restore it from backup.",
  SOURCE_IDENTITY_MISMATCH:
    'The store and the ledger disagree about who owns these pages; restore the state database that published them ' +
    'from backup.',
};

function provenanceError(problems: readonly ProvenanceProblem[]): SourceError {
  const [{ code }] = problems;
  const told = problems.slice(0, 10).map((problem) => problem.message);
  const more = problems.length > 10 ? `; and ${problems.length - 10} more` : '';
  const blocked =
    'All preview and publish operations of this site are blocked until then; delivery keeps working; nothing was ' +
    'changed.';
  // It names releases, pages and sources only, so a client of the server reads it whole.
  const message = `${told.join('; ')}${more}. ${REMEDIES[code] ?? LOST_RECORD} ${blocked}`;
  return new SourceError(code, message, message);
}

const NO_STATE =
  'has published releases in its store, but this state database has no identity ledger and no publisher history — ' +
  "it is not the site's state database (lost, replaced or new). Restore the site's state database from backup (the " +
  'ledger is part of the mandatory backup). Delivery keeps working; nothing was changed.';

const PARTIAL_READ =
  'New page ids cannot be verified against an incomplete history; nothing is accepted from a partial read. Nothing ' +
  'was changed.';

export type SourcesInUse = readonly Pick<SourceConfig, 'id' | 'plugin'>[];

/**
 * The identity state against a fresh store read, nothing written. Refuses with
 * SOURCE_STATE_MISSING when the store has published releases but this
 * database has no identity state and no publisher history (a lost or
 * replaced state database: restore it from backup; it is never silently
 * recreated). `verified` is false when no complete, current read was
 * available: then no new binding may be committed.
 *
 * `sources` are those the caller works with: it read them before the lease, so
 * one of them may have been taken out for good since (SOURCE_RETIRED).
 */
export function checkIdentity(
  db: DatabaseSync,
  site: string,
  read: PublishedPages | null,
  sources: SourcesInUse,
): { state: IdentityState; verified: boolean } {
  const state = identityIn(db, site);
  refuseRetired(state.retired, sources);
  if (read?.error) throw new SourceError(read.error.code, `${read.error.message} ${PARTIAL_READ}`);
  if (!read || readIsStale(state, read)) return { state, verified: false };
  const published = read.heads.live !== null || read.heads.preview !== null;
  if (state.backfilledAt === null && published && !publisherHasHistory(db) && state.bindings.length === 0) {
    throw new SourceError('SOURCE_STATE_MISSING', `site "${site}" ${NO_STATE}`);
  }
  // Provenance: every release made since the transition must come from this database, in this or an earlier state.
  const local = provenanceIdentity(db, site);
  if (local && read.releases) {
    const owners = new Map(state.ledger.map((row) => [row.page_id, row.owner]));
    const problems = checkProvenance({
      site,
      releases: read.releases,
      transitions: read.transitions ?? { live: null, preview: null },
      local,
      ledgerOwner: (pageId) => owners.get(pageId),
    });
    if (problems.length > 0) throw provenanceError(problems);
  }
  return { state, verified: true };
}
