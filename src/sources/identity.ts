// Durable, order-independent page identity and the page ledger
// (owner decisions of fix rounds 1 and 2),
// kept in the site's one authoritative state database (the publisher's
// SQLite file) and written only under the state lease.
//
// - source_bindings: (site, source, native_id) → page_id, permanent once
//   written; the current page path is never consulted again for it.
// - source_ids: every source that has bindings, its plugin and the accepted
//   upstream binding (renaming a bound source or swapping its plugin is
//   refused; displayName is free).
// - page_ledger: every page ID the site has ever bound or published, with
//   its owner (a source ID, or null for a page observed in the store whose
//   owner was never established). Rows are never removed and an owner never
//   changes, so an unpublish or a rollback can never free an ID. A binding
//   reserves its ID here *before* any store write (write-ahead); the store's
//   live and preview chains — every release a rollback can reach — are
//   recorded as `observed`/`published` (verify).
// - ownership_acceptances: the one sanctioned transfer: an operator's
//   explicit acceptance that a source takes over pages published before
//   (by a single working folder) whose owner was never
//   established (`foliwake source adopt-pages <id>`).
//
// bindPageIds() is a pure function of (configuration, bindings, ledger,
// acceptances, requested native IDs):
//   1. an existing binding wins;
//   2. a native ID that is a ledger ID:
//      - owned by the requesting source → adopted;
//      - owner not established: adopted when the operator accepted it for
//        this source; the primary source (the entry with id `content`)
//        adopts the pages it published as a single folder (paths it owns or
//        nobody owns); a page at a path this source owns but not accepted →
//        SOURCE_OWNERSHIP_UNACCEPTED (blocked, never renamed); otherwise the
//        native ID merely coincides → namespaced;
//      - owned by another source → SOURCE_ID_CONFLICT for the primary,
//        namespaced for others;
//   3. the primary source binds a valid native ID bare;
//   4. otherwise a namespaced ID `<head slug>-<hash>` (namespaced-id.ts) with the hash over
//      the JSON-encoded pair [source ID, native ID]; a collision with any
//      taken ID is SOURCE_ID_CONFLICT (never a fallback chosen by order).
// Native IDs are never used in file paths or store keys.
import type { DatabaseSync } from 'node:sqlite';

import { isValidId } from '../content/paths.js';
import { type Ownership, type SourceConfig, type SourceProblem, SourceError, ownsPath } from './config.js';
import { currentPaths, publisherHasHistory, readIdentityState } from './identity-read.js';
import type { BindingBasis, BindingRow, IdentityState, LedgerRow, PublishedPages } from './identity-schema.js';
import { applyPublishedPages, ensureIdentityTables } from './identity-write.js';
import { LOCAL_MARKDOWN_ID } from './local-markdown/index.js';
import { NAMESPACE_HASH_LENGTH, namespacedPageId } from './namespaced-id.js';
import { checkProvenance, ensureDbInstance, provenanceIdentity } from './provenance.js';

export type {
  Acceptance,
  BindingBasis,
  BindingRow,
  IdentityState,
  LedgerHead,
  LedgerRow,
  LedgerState,
  PublishedPage,
  PublishedPages,
  SourceIdRow,
} from './identity-schema.js';
export { IDENTITY_SCHEMA } from './identity-schema.js';
export { EMPTY_IDENTITY, currentPaths, publisherHasHistory, readIdentityFile, readIdentityState } from './identity-read.js';
export { acceptOwnership, applyPublishedPages, commitBindings, ensureIdentityTables } from './identity-write.js';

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

/**
 * Bound sources missing from the configuration (a rename is not supported)
 * or now naming another plugin. displayName changes are free.
 */
export function boundSourceProblems(state: IdentityState, sources: readonly Pick<SourceConfig, 'id' | 'plugin'>[]): SourceProblem[] {
  const problems: SourceProblem[] = [];
  for (const row of state.sourceIds) {
    const count = state.bindings.filter((b) => b.source === row.source).length;
    if (count === 0) continue;
    const source = sources.find((s) => s.id === row.source);
    if (!source) {
      problems.push({ code: 'SOURCE_BOUND_ID_REMOVED', message: `source "${row.source}" has ${count} bound page(s) but is no longer configured; keep it (it may be disabled: enabled: false). Renaming a bound source is not supported.` });
    } else if (source.plugin !== row.plugin) {
      problems.push({ code: 'SOURCE_BOUND_PLUGIN_CHANGED', message: `source "${row.source}" was bound with plugin "${row.plugin}" and now names "${source.plugin}"; a bound source cannot change its plugin (add a new source instead).` });
    }
  }
  return problems;
}

// ---------------------------------------------------------------- allocation

const keyOf = (source: string, nativeId: string): string => JSON.stringify([source, nativeId]);
export const bindKey = keyOf;
export { NAMESPACE_HASH_LENGTH, namespacedPageId };

export interface BindRequest {
  source: string;
  nativeId: string;
  /** The readable head of a namespaced ID (the item's mapped or document path, listed-paths.ts); absent: the native ID. */
  head?: string;
}

export interface BindSource {
  id: string;
  primary: boolean;
  ownership: readonly Ownership[];
}

export interface BindResult {
  pageId: string;
  basis: BindingBasis;
  /** False when it is a new binding (to commit). */
  existing: boolean;
}

export type BindConflictCode = 'SOURCE_ID_CONFLICT' | 'SOURCE_OWNERSHIP_UNACCEPTED';

export interface BindOutcome {
  /** By request key `JSON.stringify([source, nativeId])`. */
  assigned: Map<string, BindResult>;
  conflicts: Array<{ source: string; nativeId: string; code: BindConflictCode; message: string }>;
}

/**
 * Page IDs for `requests`, from the persisted state only (order-independent):
 * see the rules at the top of this module. `sources` is every configured
 * source of the site (ownership decides adoption).
 */
export function bindPageIds({ sources, requests, state }: { site?: string; sources: readonly BindSource[]; requests: readonly BindRequest[]; state: Pick<IdentityState, 'bindings' | 'ledger' | 'acceptances'> }): BindOutcome {
  const assigned = new Map<string, BindResult>();
  const conflicts: BindOutcome['conflicts'] = [];
  const byKey = new Map(state.bindings.map((b) => [keyOf(b.source, b.native_id), b]));
  const boundPage = new Map(state.bindings.map((b) => [b.page_id, keyOf(b.source, b.native_id)]));
  const ledger = new Map(state.ledger.map((r) => [r.page_id, r]));
  const sourceOf = (id: string): BindSource | undefined => sources.find((s) => s.id === id);
  const ownersOf = (paths: readonly string[]): string[] => [...new Set(paths.flatMap((pagePath) => sources.filter((s) => ownsPath(s.ownership, pagePath)).map((s) => s.id)))];
  const namespaced: BindRequest[] = [];

  for (const request of [...new Map(requests.map((r) => [keyOf(r.source, r.nativeId), r])).values()]) {
    const key = keyOf(request.source, request.nativeId);
    const existing = byKey.get(key);
    if (existing) {
      assigned.set(key, { pageId: existing.page_id, basis: existing.basis, existing: true });
      continue;
    }
    const primary = sourceOf(request.source)?.primary === true;
    const native = request.nativeId;
    const conflict = (code: BindConflictCode, message: string): void => {
      conflicts.push({ source: request.source, nativeId: native, code, message });
    };
    if (!isValidId(native)) {
      namespaced.push(request);
      continue;
    }
    const elsewhere = boundPage.get(native);
    if (elsewhere !== undefined && elsewhere !== key) {
      if (primary) conflict('SOURCE_ID_CONFLICT', `page id "${native}" of source "${request.source}" is already bound to another source's page; change this page's id`);
      else namespaced.push(request);
      continue;
    }
    const row = ledger.get(native);
    if (row) {
      const current = currentPaths(row);
      const owners = ownersOf(current);
      const where = current.length ? current.join(' and ') : 'an unknown path';
      if (row.owner === request.source) {
        assigned.set(key, { pageId: native, basis: 'adopted-live', existing: false });
      } else if (row.owner === null) {
        const acceptance = state.acceptances.find((a) => a.page_id === native);
        if (acceptance && acceptance.to_source === request.source) {
          assigned.set(key, { pageId: native, basis: 'accepted', existing: false });
        } else if (acceptance) {
          if (primary || owners.includes(request.source)) conflict('SOURCE_ID_CONFLICT', `page id "${native}" (published at ${where}) was accepted by source "${acceptance.to_source}"`);
          else namespaced.push(request);
        } else if (primary && (owners.length === 0 || (owners.length === 1 && owners[0] === request.source))) {
          // The primary content keeps the IDs it published as a single folder.
          assigned.set(key, { pageId: native, basis: 'adopted-live', existing: false });
        } else if (owners.includes(request.source)) {
          conflict('SOURCE_OWNERSHIP_UNACCEPTED', `page id "${native}" is already published at ${where} by an earlier configuration; source "${request.source}" takes it over only after the operator accepts that explicitly: \`foliwake source adopt-pages ${request.source}\`. Nothing is renamed meanwhile.`);
        } else if (primary) {
          conflict('SOURCE_ID_CONFLICT', `page id "${native}" is published at ${where}, which source "${owners[0] ?? '(none)'}" owns; the primary source "${request.source}" cannot take it. Change this page's id or the ownership.`);
        } else {
          namespaced.push(request);
        }
      } else if (primary) {
        conflict('SOURCE_ID_CONFLICT', `page id "${native}" belongs to source "${row.owner}"; change this page's id`);
      } else {
        namespaced.push(request);
      }
      continue;
    }
    if (primary) {
      assigned.set(key, { pageId: native, basis: 'primary', existing: false });
      continue;
    }
    namespaced.push(request);
  }

  assignNamespaced(namespaced, boundPage, ledger, assigned, conflicts);
  return { assigned, conflicts };
}

/** Namespaced IDs for the requests that need one (bindPageIds' second pass). */
function assignNamespaced(namespaced: readonly BindRequest[], boundPage: ReadonlyMap<string, string>, ledger: ReadonlyMap<string, LedgerRow>, assigned: Map<string, BindResult>, conflicts: BindOutcome['conflicts']): void {
  // Namespaced IDs: a collision with any taken ID is an error, never another choice.
  const taken = new Map<string, string>(); // page id → key
  for (const [k, page] of boundPage) taken.set(k, page);
  for (const id of ledger.keys()) if (!taken.has(id)) taken.set(id, 'ledger');
  for (const [k, a] of assigned) if (!a.existing) taken.set(a.pageId, k);
  // Two requests of this batch with one namespaced id: both fail (never an order-dependent winner).
  const candidates = new Map<string, number>();
  const idOf = (r: BindRequest): string => namespacedPageId(r.source, r.nativeId, r.head);
  for (const r of namespaced) candidates.set(idOf(r), (candidates.get(idOf(r)) ?? 0) + 1);
  for (const r of namespaced) {
    const key = keyOf(r.source, r.nativeId);
    const pageId = idOf(r);
    const holder = taken.get(pageId);
    if ((candidates.get(pageId) ?? 0) > 1) {
      conflicts.push({ source: r.source, nativeId: r.nativeId, code: 'SOURCE_ID_CONFLICT', message: `the namespaced page id ${pageId} is computed for more than one native id in this batch; nothing was bound` });
      continue;
    }
    if (holder !== undefined && holder !== key) {
      conflicts.push({ source: r.source, nativeId: r.nativeId, code: 'SOURCE_ID_CONFLICT', message: `the namespaced page id ${pageId} of native id ${JSON.stringify(r.nativeId)} is already taken; nothing was bound (no fallback ID is chosen)` });
      continue;
    }
    taken.set(pageId, key);
    assigned.set(key, { pageId, basis: 'qualified', existing: false });
  }
}

/**
 * Identity as it is (the single-folder layout, local Markdown only): the native front-matter ID,
 * nothing to commit. A file without a valid id is reported by the plugin itself (CONTENT_ID_INVALID).
 */
export function bindAsIs(requests: readonly BindRequest[]): BindOutcome {
  const assigned = new Map<string, BindResult>();
  for (const r of requests) assigned.set(keyOf(r.source, r.nativeId), { pageId: r.nativeId, basis: 'primary', existing: true });
  return { assigned, conflicts: [] };
}

/** New binding rows of an outcome (to commit before any store write or selection). */
export function newBindingRows(site: string, outcome: BindOutcome, now: () => Date): BindingRow[] {
  const at = now().toISOString();
  return [...outcome.assigned.entries()]
    .filter(([, r]) => !r.existing)
    .map(([key, r]) => {
      const parsed: unknown = JSON.parse(key);
      const [source, native] = Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string' ? [parsed[0], parsed[1]] : ['', ''];
      return { site, source, native_id: native, page_id: r.pageId, basis: r.basis, created_at: at };
    })
    .sort((a, b) => (a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0));
}

/**
 * Paths a page set would take from another page ID currently published there
 * (live or preview) — that would rename a published page, which is never
 * done: the clashes, or [].
 */
export function publishedPathClashes(state: Pick<IdentityState, 'ledger'>, pages: ReadonlyArray<{ page_id: string; path: string }>): Array<{ page_id: string; path: string; published: string }> {
  const byPath = new Map<string, string>();
  for (const row of state.ledger) {
    if (row.live_path !== null) byPath.set(row.live_path, row.page_id);
    if (row.preview_path !== null && !byPath.has(row.preview_path)) byPath.set(row.preview_path, row.page_id);
  }
  const out: Array<{ page_id: string; path: string; published: string }> = [];
  for (const p of pages) {
    const published = byPath.get(p.path);
    if (published !== undefined && published !== p.page_id) out.push({ ...p, published });
  }
  return out;
}

// ---------------------------------------------------------------- verify

/** Reads the store's live and preview chains from their heads back to `stopAt` (exclusive; null = every rollback-reachable release); null when the store cannot be read completely. */
export type PublishedPagesReader = (stopAt: { live: string | null; preview: string | null }) => Promise<PublishedPages | null>;

/**
 * True when page identity needs the ledger: every layout except a single local
 * working folder (it publishes front-matter IDs as they are and writes nothing).
 */
export function needsLedger(sources: readonly Pick<SourceConfig, 'plugin'>[]): boolean {
  return !(sources.length === 1 && sources[0].plugin === LOCAL_MARKDOWN_ID);
}

/** Where an incremental store read can stop (the heads verified last); null = a full backfill. */
export function readStopAt(state: IdentityState): { live: string | null; preview: string | null } {
  if (state.backfilledAt === null) return { live: null, preview: null };
  return { live: state.heads.find((h) => h.channel === 'live')?.site_release ?? null, preview: state.heads.find((h) => h.channel === 'preview')?.site_release ?? null };
}

/**
 * Verify under the lease: records a fresh store read in the ledger (the first
 * one backfills every rollback-reachable release). Refuses with
 * SOURCE_STATE_MISSING when the store has published releases but this
 * database has no identity state and no publisher history (a lost or
 * replaced state database: restore it from backup; it is never silently
 * recreated). `verified` is false when no complete, current read was
 * available: then no new binding may be committed.
 */
export function verifyIdentity(db: DatabaseSync, site: string, read: PublishedPages | null, now: () => Date): { state: IdentityState; verified: boolean } {
  ensureIdentityTables(db, site);
  // Only layouts that need the ledger get a database identity (and thereby write provenance); a single folder never does.
  ensureDbInstance(db, site);
  let state = readIdentityState(db, site);
  if (read?.error) throw new SourceError(read.error.code, `${read.error.message} New page ids cannot be verified against an incomplete history; nothing is accepted from a partial read. Nothing was changed.`);
  if (!read || readIsStale(state, read)) return { state, verified: false };
  const published = read.heads.live !== null || read.heads.preview !== null;
  if (state.backfilledAt === null && published && !publisherHasHistory(db) && state.bindings.length === 0) {
    throw new SourceError('SOURCE_STATE_MISSING', `site "${site}" has published releases in its store, but this state database has no identity ledger and no publisher history — it is not the site's state database (lost, replaced or new). Restore the site's state database from backup (the ledger is part of the mandatory backup). Delivery keeps working; nothing was changed.`);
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
    if (problems.length) {
      const first = problems[0];
      const remedy =
        first.code === 'SOURCE_STATE_STALE'
          ? 'Restore the newest backup of this state database.'
          : first.code === 'SOURCE_FOREIGN_STATE'
            ? "Use the site's own state database (one per site); restore it from backup."
            : first.code === 'SOURCE_IDENTITY_MISMATCH'
              ? 'The store and the ledger disagree about who owns these pages; restore the state database that published them from backup.'
              : 'If the provenance object, the transition marker or the manifest was lost or changed, restore it from a backup of the bucket. If a release never got a record (it was made by an older engine or another database after the transition), there is no automatic recovery yet. Do not write with older engine versions after the transition.';
      throw new SourceError(first.code, `${problems.slice(0, 10).map((p) => p.message).join('; ')}${problems.length > 10 ? `; and ${problems.length - 10} more` : ''}. ${remedy} All preview and publish operations of this site are blocked until then; delivery keeps working; nothing was changed.`);
    }
  }
  applyPublishedPages(db, site, read, now, { backfill: state.backfilledAt === null });
  state = readIdentityState(db, site);
  return { state, verified: true };
}
