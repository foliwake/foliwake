// The structured result of «Take into preview» (design 2026-11-13 §8.2): which pages a preview
// job's syncs changed, added, removed and deferred, by page ID. Until now these numbers lived only
// in the text of `steps[].message`; the Pages screen shows them as its result banner.
//
// Computed per sync step from what the engine already returns: the snapshot selected before the
// sync (read before it starts) and after it (`SyncResult.items`, compared by input digest and
// path), the deferral diagnostics (SOURCE_ITEM_DEFERRED: kept at the previous version) and the
// scope report's `affected` pages (retained pages touched by the update; reported only).
import type { SourceDiagnostic } from '../sources/plugin-api.js';
import type { SnapshotItem } from '../sources/snapshots.js';
import type { ScopeReport } from '../sources/scoped.js';
import { DEFERRED_CODE } from '../sources/deferral.js';

export interface PreviewChanges {
  changed: string[];
  added: string[];
  removed: string[];
  deferred: Array<{ pageId: string; file: string; message: string }>;
  affected: string[];
  /** What the pages were compared with (preview-result.ts); absent: counted by the syncs alone. */
  against?: 'preview' | 'live' | 'nothing';
}

export const noChanges = (): PreviewChanges => ({ changed: [], added: [], removed: [], deferred: [], affected: [] });

type Item = Pick<SnapshotItem, 'native_id' | 'page_id' | 'path' | 'digest' | 'document'>;

const sorted = (ids: Iterable<string>): string[] => [...new Set(ids)].sort();

/** One sync's changes: `before` the selected snapshot's items when the sync started (null: none was selected). */
export function syncChanges(before: readonly Item[] | null, after: readonly Item[], diagnostics: readonly SourceDiagnostic[], scope: Pick<ScopeReport, 'affected'> | null | undefined): PreviewChanges {
  const was = new Map((before ?? []).map((item) => [item.native_id, item]));
  const now = new Map(after.map((item) => [item.native_id, item]));
  const changed: string[] = [];
  const added: string[] = [];
  for (const item of after) {
    const old = was.get(item.native_id);
    if (!old) added.push(item.page_id);
    else if (old.digest !== item.digest || old.path !== item.path) changed.push(item.page_id);
  }
  const removed = (before ?? []).filter((item) => !now.has(item.native_id)).map((item) => item.page_id);
  const deferred = diagnostics
    .filter((d) => d.code === DEFERRED_CODE && d.nativeId !== null)
    .map((d) => {
      const item = now.get(d.nativeId ?? '') ?? was.get(d.nativeId ?? '');
      return { pageId: item?.page_id ?? d.nativeId ?? '', file: d.origin?.kind === 'file' ? d.origin.file : (item?.document ?? d.nativeId ?? ''), message: d.message };
    })
    .filter((d) => d.pageId !== '');
  return { changed: sorted(changed), added: sorted(added), removed: sorted(removed), deferred, affected: sorted((scope?.affected ?? []).map((a) => a.pageId)) };
}

/** The changes of several syncs (one preview job) together. */
export function mergeChanges(parts: readonly PreviewChanges[]): PreviewChanges {
  const out = noChanges();
  for (const part of parts) {
    out.changed.push(...part.changed);
    out.added.push(...part.added);
    out.removed.push(...part.removed);
    out.deferred.push(...part.deferred);
    out.affected.push(...part.affected);
  }
  return { changed: sorted(out.changed), added: sorted(out.added), removed: sorted(out.removed), deferred: out.deferred, affected: sorted(out.affected) };
}
