// Whether the identity state of a site (identity.ts) and a fresh read of its store agree. Nothing is written here: a
// plan of what would happen asks the same questions as the work that then writes (verifyIdentity()).
import type { DatabaseSync } from 'node:sqlite';

import { type SourceConfig, SourceError } from './config.js';
import { hasTable, identityIn, integer, isRecord, publisherHasHistory } from './identity-read.js';
import type { IdentityState, PublishedPages } from './identity-schema.js';
import {
  type ProvenanceProblem,
  type ProvenanceProblemCode,
  type ReleaseObservation,
  checkProvenance,
  provenanceIdentity,
  provenanceKey,
  transitionKey,
} from './provenance.js';
import { refuseLostRetirement, refuseRetired } from './retirement.js';
import type { Store } from '../store/types.js';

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
  'Without a backup of the bucket, the storage has to be made anew: foliwake site reset-storage.';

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
  return new SourceError(code, `${told.join('; ')}${more}. ${REMEDIES[code] ?? LOST_RECORD} ${blocked}`);
}

type NamedRelease = Pick<ReleaseObservation, 'channel' | 'site_release' | 'generation'>;

/** Whether a verification has passed the release: the next ones start after it and never read it again. */
function isPassed(db: DatabaseSync, site: string, { channel, generation }: NamedRelease): boolean {
  if (!hasTable(db, 'ledger_heads')) return false;
  const query = 'SELECT 1 FROM ledger_heads WHERE site = ? AND channel = ? AND generation >= ?';
  return db.prepare(query).get(site, channel, generation) !== undefined;
}

/**
 * The provenance record of the release the next one stands on, or the refusal when it must have one (by the rule of
 * checkProvenance()) and has lost it since a verification passed it: nothing would read that release again, and what
 * its record said would be forgotten. One not passed yet refuses the next verification, so a rollback over it goes on.
 * So does what a database without an identity makes: it writes no records (a site with one local folder needs none, and
 * reads nothing more here), and a site that has them refuses a release without one.
 */
export async function readProvenance(
  store: Pick<Store, 'get'>,
  db: DatabaseSync,
  site: string,
  release: NamedRelease,
): Promise<{ provenance: unknown; refusal: SourceError | null }> {
  const read = async (key: string): Promise<unknown> => {
    const object = await store.get(key);
    return object.status === 'ok' ? JSON.parse(object.body.toString('utf8')) : null;
  };
  const { channel, site_release } = release;
  const local = provenanceIdentity(db, site);
  if (local === null) return { provenance: null, refusal: null };
  const provenance = await read(provenanceKey(channel, site_release));
  if (provenance !== null || !isPassed(db, site, release)) return { provenance, refusal: null };
  const marker = await read(transitionKey(channel));
  const from = isRecord(marker) ? integer(marker.from_generation) : null;
  const without = { site_release_digest: '', content_release: '', content_release_digest: '' };
  const problems = checkProvenance({
    site,
    releases: [{ ...release, ...without, content_release_valid: true, provenance }],
    transitions: { ...local.transitions, [channel]: from },
    local,
    ledgerOwner: () => undefined,
  });
  return { provenance, refusal: problems.length === 0 ? null : provenanceError(problems) };
}

const NO_STATE =
  'has published releases in its store, but this state database has no identity ledger and no publisher history — ' +
  "it is not the site's state database (lost, replaced or new). Restore the site's state database from backup (the " +
  'ledger is part of the mandatory backup). Delivery keeps working; nothing was changed.';

const PARTIAL_READ =
  'New page ids cannot be verified against an incomplete history; nothing is accepted from a partial read. Nothing ' +
  'was changed.';

export type SourcesInUse = readonly Pick<SourceConfig, 'id' | 'plugin'>[];

/** `marking`: a removal looks, which may write a retirement again that this database lost. */
export interface IdentityCheck {
  marking?: boolean;
}

/**
 * The identity state against a fresh store read, nothing written. Refuses with
 * SOURCE_STATE_MISSING when the store has published releases but this
 * database has no identity state and no publisher history (a lost or
 * replaced state database: restore it from backup; it is never silently
 * recreated). `verified` is false when no complete, current read was
 * available: then no new binding may be committed.
 *
 * `sources` are those the caller works with: it read them before the lease, so
 * one of them may have been taken out for good since (SOURCE_RETIRED). A
 * release made after a retirement this database does not know refuses too,
 * except for a removal (`marking`).
 */
export function checkIdentity(
  db: DatabaseSync,
  site: string,
  read: PublishedPages | null,
  sources: SourcesInUse,
  { marking = false }: IdentityCheck = {},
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
    const problems = checkProvenance({
      site,
      releases: read.releases,
      transitions: read.transitions ?? { live: null, preview: null },
      local,
      ledgerOwner: (pageId) => state.ledger.find((r) => r.page_id === pageId)?.owner,
    });
    if (problems.length > 0) throw provenanceError(problems);
    if (!marking) refuseLostRetirement(read.releases, state.retired);
  }
  return { state, verified: true };
}
