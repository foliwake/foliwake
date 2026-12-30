// A page whose source item was re-created (file-id identity: a Drive file deleted and uploaded again
// at the same place is a new file ID) keeps its page ID: the new item is bound to the existing page,
// so the page keeps its address, its live version and its history, and the next preview/publish shows
// the new content as an ordinary change of that page. Two ways in:
//
// - automatic, during a sync, only when it is unambiguous (`withReplacements`): a new item's
//   discovery path is mapped by a rule to a path where exactly one page of the same source is live or
//   in preview now, that page's bound item is no longer listed by the source, and no other listed item
//   maps to that path. Anything else is left to the existing checks (a duplicate path is an error).
// - explicit (`foliwake page replace`, src/core/sources/replace-page.ts): the operator names the
//   page's path and the item that should feed it.
//
// Either way the binding of the old item is removed and the new item's binding names the old page ID
// (the one sanctioned rebinding of `source_bindings`; the page ledger keeps the page, its owner and its
// published paths, only its native ID changes), and the change is recorded in `page_replacements`.
import type { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../shared/sqlite-transaction.js';
import { type BindOutcome, type BindRequest, type BindingRow, type IdentityState, bindKey } from './identity.js';
import { type CompiledRule, mapDocument, ruleFieldNames } from './mappings.js';
import type { ItemDescriptor, SourceDiagnostic } from './plugin-api.js';
import { bumpLedgerSeq } from './provenance.js';
import type { SnapshotItem } from './snapshot-manifest.js';

export interface Replacement {
  source: string;
  pageId: string;
  /** The page path the page is live and/or in preview at (and the new item maps to). */
  path: string;
  /** Where the page is at that path now. */
  channels: Array<'live' | 'preview'>;
  oldNativeId: string;
  newNativeId: string;
  basis: BindingRow['basis'];
  /** Source-relative document paths and title, as the source shows them (null: not known). */
  oldDocument: string | null;
  newDocument: string | null;
  newTitle: string | null;
  /** Explicit replacement only: the unpublished page the new item was bound to before (its binding is removed). */
  droppedPageId?: string | null;
}

export const REPLACEMENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS page_replacements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  page_id TEXT NOT NULL,
  path TEXT NOT NULL,
  source TEXT NOT NULL,
  old_native_id TEXT NOT NULL,
  new_native_id TEXT NOT NULL,
  old_document TEXT,
  new_document TEXT,
  new_title TEXT,
  dropped_page_id TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('sync', 'command')),
  replaced_by TEXT NOT NULL,
  replaced_at TEXT NOT NULL
);
`;

/** One row of the replacement journal. */
export interface ReplacementRecord {
  page_id: string;
  path: string;
  source: string;
  old_native_id: string;
  new_native_id: string;
  old_document: string | null;
  new_document: string | null;
  new_title: string | null;
  dropped_page_id: string | null;
  reason: 'sync' | 'command';
  replaced_by: string;
  replaced_at: string;
}

/** The page path a rule gives each listed item's discovery path (items without one, or no rule path, are left out). */
export function predictedPaths(items: readonly ItemDescriptor[], sourceId: string, rules: readonly CompiledRule[]): Map<string, string> {
  const out = new Map<string, string>();
  if (rules.length === 0) return out;
  const fields = ruleFieldNames(rules);
  for (const item of items) {
    if (item.path === undefined) continue;
    const mapping = mapDocument(rules, item.path, sourceId, fields);
    if (mapping.kind === 'page' && mapping.values.path !== undefined) out.set(item.nativeId, mapping.values.path);
  }
  return out;
}

const channelsAt = (row: IdentityState['ledger'][number], at: string): Array<'live' | 'preview'> => [...(row.live_path === at ? ['live' as const] : []), ...(row.preview_path === at ? ['preview' as const] : [])];

/**
 * The automatic replacements of one source's sync (see the top of this module), and the outcome with
 * those items bound to the existing pages. A pure function of its inputs, so the selection re-check
 * gives the same answer for the same state. `requests` must be the source's complete listing.
 */
export function withReplacements(
  outcome: BindOutcome,
  { source, requests, items, predicted, state, previous = [] }: { source: string; requests: readonly BindRequest[]; items: readonly ItemDescriptor[]; predicted: ReadonlyMap<string, string>; state: Pick<IdentityState, 'bindings' | 'ledger'>; previous?: readonly SnapshotItem[] },
): { outcome: BindOutcome; replacements: Replacement[] } {
  const listed = new Set(requests.filter((r) => r.source === source).map((r) => r.nativeId));
  const byPath = new Map<string, string[]>();
  for (const nativeId of listed) {
    const at = predicted.get(nativeId);
    if (at !== undefined) byPath.set(at, [...(byPath.get(at) ?? []), nativeId]);
  }
  const assigned = new Map(outcome.assigned);
  const replacements: Replacement[] = [];
  for (const [at, claimants] of [...byPath].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (claimants.length !== 1) continue; // two items for one path: the content check reports it, nothing is guessed
    const nativeId = claimants[0];
    const key = bindKey(source, nativeId);
    const fresh = assigned.get(key);
    if (!fresh || fresh.existing) continue; // only an item without a binding yet
    const holders = state.ledger.filter((row) => row.owner === source && channelsAt(row, at).length > 0);
    if (holders.length !== 1) continue;
    const holder = holders[0];
    const bound = state.bindings.find((b) => b.source === source && b.page_id === holder.page_id);
    if (!bound || listed.has(bound.native_id)) continue; // its own item is still there: not a re-created file
    const item = items.find((i) => i.nativeId === nativeId);
    assigned.set(key, { pageId: holder.page_id, basis: bound.basis, existing: false });
    replacements.push({
      source,
      pageId: holder.page_id,
      path: at,
      channels: channelsAt(holder, at),
      oldNativeId: bound.native_id,
      newNativeId: nativeId,
      basis: bound.basis,
      oldDocument: previous.find((p) => p.native_id === bound.native_id)?.document ?? null,
      newDocument: item?.path ?? null,
      newTitle: item?.title ?? null,
    });
  }
  return { outcome: { assigned, conflicts: outcome.conflicts }, replacements };
}

/** What a sync carries from its discovery to its selection: the replacements and how they were found (re-checked there). */
export interface SyncReplacements {
  outcome: BindOutcome;
  replacements: Replacement[];
  items: ItemDescriptor[];
  predicted: Map<string, string>;
}

/** The sync's decision (acquire): `bound` is bindPageIds' outcome over the source's complete listing `items`. */
export function replaceGone(bound: BindOutcome, { source, requests, items, rules, state, previous }: { source: string; requests: readonly BindRequest[]; items: ItemDescriptor[]; rules: readonly CompiledRule[]; state: Pick<IdentityState, 'bindings' | 'ledger'>; previous: readonly SnapshotItem[] }): SyncReplacements {
  const predicted = predictedPaths(items, source, rules);
  return { ...withReplacements(bound, { source, requests, items, predicted, state, previous }), items, predicted };
}

/** The warning a sync shows for each automatic replacement (the author sees what happened). */
export function replacementNotice(r: Replacement): Pick<SourceDiagnostic, 'code' | 'severity' | 'message' | 'fix' | 'nativeId'> {
  const from = r.oldDocument === null ? r.oldNativeId : `${r.oldDocument} (${r.oldNativeId})`;
  const to = r.newDocument === null ? r.newNativeId : `${r.newDocument} (${r.newNativeId})`;
  return {
    code: 'SOURCE_PAGE_REPLACED',
    severity: 'warning',
    nativeId: r.newNativeId,
    message: `page ${r.pageId} at ${r.path} (${r.channels.join(' and ')}): its source item ${from} is gone, so ${to} now feeds it; the page keeps its address, its live version and its history`,
    fix: 'Nothing to do if the file was re-created on purpose: preview and publish the page as usual (live changes only when it is published).',
  };
}

/** A replaced item whose page did not end up at the path it was matched by (front matter moved it): the sync is refused. */
export function replacementProblems(replacements: readonly Replacement[], items: readonly Pick<SnapshotItem, 'native_id' | 'path'>[]): Array<{ nativeId: string; message: string }> {
  const out: Array<{ nativeId: string; message: string }> = [];
  for (const r of replacements) {
    const now = items.find((i) => i.native_id === r.newNativeId)?.path;
    if (now !== undefined && now !== r.path) out.push({ nativeId: r.newNativeId, message: `${r.newDocument ?? r.newNativeId}: its rule path ${r.path} matched page ${r.pageId}, but the page reads as ${now}; nothing was replaced. Remove the \`path\` from its front matter, or use \`foliwake page replace\`` });
  }
  return out;
}

/**
 * Commits replacements (under the state lease, before any store write): for each one the old item's
 * binding is removed and the new item's written for the same page, the ledger names the new item, and
 * the journal records it, in one transaction. Returns the binding rows that are not replacements (for
 * commitBindings). A row that changed meanwhile throws: the caller fails the job, nothing is reassigned.
 */
export function commitReplacements(db: DatabaseSync, site: string, rows: readonly BindingRow[], replacements: readonly Replacement[], { now, by, reason }: { now: () => Date; by: string; reason: 'sync' | 'command' }): BindingRow[] {
  if (replacements.length === 0) return [...rows];
  db.exec(REPLACEMENT_SCHEMA);
  const at = now().toISOString();
  const taken = new Set<BindingRow>();
  db.exec('BEGIN IMMEDIATE');
  try {
    const unbind = db.prepare('DELETE FROM source_bindings WHERE site = ? AND source = ? AND native_id = ? AND page_id = ?');
    const bind = db.prepare('INSERT INTO source_bindings (site, source, native_id, page_id, basis, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const ledger = db.prepare('UPDATE page_ledger SET native_id = ?, updated_at = ? WHERE site = ? AND page_id = ? AND owner = ?');
    const journal = db.prepare('INSERT INTO page_replacements (site, page_id, path, source, old_native_id, new_native_id, old_document, new_document, new_title, dropped_page_id, reason, replaced_by, replaced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of replacements) {
      const row = rows.find((b) => b.source === r.source && b.native_id === r.newNativeId && b.page_id === r.pageId);
      if (!row) throw new Error(`no binding row for the replacement of page ${r.pageId}`);
      taken.add(row);
      if (r.droppedPageId && Number(unbind.run(site, r.source, r.newNativeId, r.droppedPageId).changes) !== 1) throw new Error(`the binding of page ${r.droppedPageId} changed meanwhile`);
      if (Number(unbind.run(site, r.source, r.oldNativeId, r.pageId).changes) !== 1) throw new Error(`the binding of page ${r.pageId} changed meanwhile`);
      bind.run(site, r.source, r.newNativeId, r.pageId, r.basis, row.created_at);
      if (Number(ledger.run(r.newNativeId, at, site, r.pageId, r.source).changes) !== 1) throw new Error(`page ${r.pageId} is not owned by source ${r.source} in the ledger`);
      journal.run(site, r.pageId, r.path, r.source, r.oldNativeId, r.newNativeId, r.oldDocument, r.newDocument, r.newTitle, r.droppedPageId ?? null, reason, by, at);
    }
    bumpLedgerSeq(db, site);
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw error;
  }
  return rows.filter((row) => !taken.has(row));
}

/** The replacement journal of a site, oldest first (empty before the first replacement). */
export function readReplacements(db: DatabaseSync, site: string): ReplacementRecord[] {
  db.exec(REPLACEMENT_SCHEMA);
  return db
    .prepare('SELECT page_id, path, source, old_native_id, new_native_id, old_document, new_document, new_title, dropped_page_id, reason, replaced_by, replaced_at FROM page_replacements WHERE site = ? ORDER BY id')
    .all(site)
    .map((row) => ({
      page_id: String(row.page_id),
      path: String(row.path),
      source: String(row.source),
      old_native_id: String(row.old_native_id),
      new_native_id: String(row.new_native_id),
      old_document: row.old_document === null ? null : String(row.old_document),
      new_document: row.new_document === null ? null : String(row.new_document),
      new_title: row.new_title === null ? null : String(row.new_title),
      dropped_page_id: row.dropped_page_id === null ? null : String(row.dropped_page_id),
      reason: row.reason === 'command' ? 'command' : 'sync',
      replaced_by: String(row.replaced_by),
      replaced_at: String(row.replaced_at),
    }));
}
