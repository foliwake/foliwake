// The scope of `sources.sync` (fast preview, E1): which items of which source a scoped sync reads.
// `items` names native IDs of the one targeted source; `pages` names page IDs, each found in the
// selected snapshot of a targeted source. A source none of them names is not synced at all. The
// sync of a source with requested items reads them, keeps every other item by its content
// fingerprint (or by revision, scoped.ts) and reads the rest, so the selection stays complete.
import { MAX_SCOPED_TARGETS } from '../../sources/scoped.js';
import type { SourceConfig } from '../../sources/config.js';
import { type SourceSite, readManifest, readSelection } from '../../sources/snapshots.js';
import { refusal } from '../errors.js';

export interface SyncScopeInput {
  items?: string[] | undefined;
  pages?: string[] | undefined;
}

/** Native IDs to read, by source ID; a targeted source that is absent is not synced. */
export type ScopedItems = Map<string, string[]>;

/** Page ID → [source, native ID] in the selected snapshots of `sources`. */
async function selectedPages(site: SourceSite, sources: readonly SourceConfig[]): Promise<Map<string, [string, string]>> {
  const found = new Map<string, [string, string]>();
  for (const source of sources) {
    const selection = await readSelection(site, source.id);
    if (!selection) continue;
    for (const item of (await readManifest(site, source.id, selection.snapshot)).items) found.set(item.page_id, [source.id, item.native_id]);
  }
  return found;
}

/** The scope by source; refused when it names nothing, too much, or a page no targeted source has selected. */
export async function scopedItems(site: SourceSite, sources: readonly SourceConfig[], scope: SyncScopeInput, oneSource: boolean): Promise<ScopedItems> {
  const out: ScopedItems = new Map();
  const add = (source: string, nativeId: string): void => {
    const list = out.get(source) ?? [];
    if (!list.includes(nativeId)) list.push(nativeId);
    out.set(source, list);
  };
  if (scope.items?.length) {
    if (!oneSource || sources.length !== 1) throw refusal('SYNC_SCOPE_INVALID', 'invalid', '`scope.items` names native IDs of one source: give `target.source`.');
    for (const id of scope.items) add(sources[0]!.id, id);
  }
  if (scope.pages?.length) {
    const pages = await selectedPages(site, sources);
    const unknown = scope.pages.filter((page) => !pages.has(page));
    if (unknown.length) throw refusal('SYNC_SCOPE_UNKNOWN_PAGE', 'not_found', `No synced source has page ${unknown.map((p) => `"${p}"`).join(', ')} in its selected snapshot. A new document is found by a sync of its whole source.`);
    for (const page of scope.pages) add(...pages.get(page)!);
  }
  if (out.size === 0) throw refusal('SYNC_SCOPE_INVALID', 'invalid', '`scope` names no item and no page.');
  for (const [source, ids] of out) if (ids.length > MAX_SCOPED_TARGETS) throw refusal('SYNC_SCOPE_INVALID', 'invalid', `A scoped sync reads at most ${MAX_SCOPED_TARGETS} items of a source; "${source}" has ${ids.length}.`);
  return out;
}

/** At submit: a scope is refused with `full`, or when it names nothing the targeted sources can read. */
export async function checkSyncScope(site: SourceSite, targeted: readonly SourceConfig[], input: { target: object; scope?: SyncScopeInput | undefined; full?: boolean | undefined }): Promise<void> {
  if (!input.scope) return;
  if (input.full) throw refusal('SYNC_SCOPE_INVALID', 'invalid', '`scope` reads some items, `full` every one: give one of them.');
  await scopedItems(site, targeted, input.scope, 'source' in input.target);
}
