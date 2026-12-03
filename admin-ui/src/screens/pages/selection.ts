// Bulk selection on Pages. Only pages that can be published from the current
// preview (`selectable`: new, changed or moved) are ever added; the result is
// still the explicit list of page IDs the confirmation shows and the publish
// request sends with the reviewed `expect`.
import type { ReleasePage } from '../../api/types';

type Selectable = Pick<ReleasePage, 'pageId' | 'selectable'>;

/** The header checkbox of the shown rows: none, some or all of their selectable pages are selected. */
export function shownState(shown: readonly Selectable[], selected: readonly string[]): 'none' | 'some' | 'all' {
  const ids = shown.filter((p) => p.selectable).map((p) => p.pageId);
  const count = ids.filter((id) => selected.includes(id)).length;
  return count === 0 ? 'none' : count === ids.length ? 'all' : 'some';
}

/** Selects (or, when all are selected, unselects) the shown selectable pages; selections hidden by the filters stay. */
export function toggleShown(shown: readonly Selectable[], selected: readonly string[]): string[] {
  const ids = shown.filter((p) => p.selectable).map((p) => p.pageId);
  if (shownState(shown, selected) === 'all') return selected.filter((id) => !ids.includes(id));
  return [...selected, ...ids.filter((id) => !selected.includes(id))];
}

/** Ticked pages that can still be published from the current preview (others drop out). */
export function keepPublishable(list: readonly string[], publishable: ReadonlySet<string>): string[] {
  return list.filter((id) => publishable.has(id));
}

/**
 * A new preview (this tab's or another's) clears the ticked pages; the screen says so only
 * when a selection or a confirmation was shown for an earlier preview. The first read is not a change.
 */
export function previewChanged(before: string | null, previewRelease: string | null, hadSelection: boolean): boolean {
  return before !== null && previewRelease !== null && before !== previewRelease && hadSelection;
}

/** One page ticked or unticked; the order of the others stays. */
export function toggled(list: string[], id: string, on: boolean): string[] {
  return on ? (list.includes(id) ? list : [...list, id]) : list.filter((x) => x !== id);
}

/** Selected pages the filters hide: they stay selected and are counted, never dropped. */
export function hiddenCount(selected: readonly string[], visibleIds: ReadonlySet<string>): number {
  return selected.filter((id) => !visibleIds.has(id)).length;
}
