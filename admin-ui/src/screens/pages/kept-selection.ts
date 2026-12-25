// What is selected for publication, per site, kept while the dashboard runs. Another screen (the storage graph,
// History) takes the Pages screen away; coming back must find exactly the pages that were selected, or a person would
// publish pages they had excluded. It belongs to the preview it was made in: only another preview, or another problem
// of the site, starts it anew. Pure: test/admin-ui/page-selection.test.js runs it in node.
import { type Selection, everything, isEverything } from './select-rules';
import { previewChanged } from './selection';

export interface KeptSelection {
  /** The site's problem it was made under; null: none. */
  problem: string | null;
  /** The preview it was made in; null until one was read. */
  release: string | null;
  selection: Selection;
  /** A new preview reset it after it was changed by hand, and nobody has answered that yet. */
  cleared: boolean;
}

const keptBySite = new Map<string, KeptSelection>();

export function keep(site: string, state: KeptSelection): KeptSelection {
  keptBySite.set(site, state);
  return state;
}

/** The selection of a site: the kept one, else every page to publish. The same object until it changes. */
export function keptSelection(site: string, problem: string | null): KeptSelection {
  const kept = keptBySite.get(site);
  if (kept !== undefined && kept.problem === problem) return kept;
  return keep(site, { problem, release: null, selection: everything(), cleared: false });
}

/**
 * The selection once `release` is the preview under review. Null (not read yet, or none) says nothing about it.
 * `confirming`: a confirmation of it was open.
 */
export function withPreview(state: KeptSelection, release: string | null, confirming: boolean): KeptSelection {
  if (release === null || release === state.release) return state;
  const touched = confirming || !isEverything(state.selection);
  const cleared = state.cleared || previewChanged(state.release, release, touched);
  return { ...state, release, selection: everything(), cleared };
}

export const withSelection = (state: KeptSelection, selection: Selection): KeptSelection =>
  selection === state.selection ? state : { ...state, selection };
