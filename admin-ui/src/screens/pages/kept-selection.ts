// What a person has said about publishing a site's pages, kept while the dashboard runs, and the identity every part
// of one publication decision carries. Another screen (the storage graph, History) takes the Pages screen away; coming
// back must find exactly what was said, or a person would publish pages they had excluded.
//
// It is kept as said, also when a new preview comes: a preview made in a terminal shows up within seconds, and must
// not tick a page again that somebody had excluded. A page that is not to be published just now (it is live already, or
// not in this preview) keeps its tick or its exclusion too, because it may be again. What can be published now is
// computed from it (fittedTo, publishableNow) and never written back.
//
// A new preview is another decision all the same: an open confirmation of the one before counts for nothing, the screen
// says that the preview changed, and the consent to publish a source's older version is asked again.
//
// Pure: test/admin-ui/page-selection.test.js runs it in node.
import { type Selection, everything, isEverything } from './select-rules';
import { previewChanged } from './selection';

export interface KeptSelection {
  /** The preview it is about; null until one was read. */
  release: string | null;
  selection: Selection;
  /** Sources whose pages may be published from the previously accepted version. */
  useSelected: readonly string[];
  /** A new preview came after it was changed by hand, and nobody has answered that yet. */
  carried: boolean;
  /** Another number after everything that is said, never used again: it tells an answer to an older question. */
  revision: number;
}

/** One publication decision: whose pages, in which reviewed preview, by which words. */
export interface Decision {
  site: string;
  preview: string | null;
  revision: number;
}

export const sameDecision = (one: Decision, other: Decision): boolean =>
  one.site === other.site && one.preview === other.preview && one.revision === other.revision;

const keptBySite = new Map<string, KeptSelection>();
let lastRevision = 0;

function fresh(): KeptSelection {
  lastRevision += 1;
  return { release: null, selection: everything(), useSelected: [], carried: false, revision: lastRevision };
}

export function keep(site: string, state: KeptSelection): KeptSelection {
  keptBySite.set(site, state);
  return state;
}

/** The selection of a site: the kept one, else every page to publish. The same object until it changes. */
export const keptSelection = (site: string): KeptSelection => keptBySite.get(site) ?? keep(site, fresh());

/**
 * The selection once `release` is the preview under review. Null (not read yet, or none) says nothing about it.
 * `confirming`: a confirmation of it was open.
 */
export function withPreview(state: KeptSelection, release: string | null, confirming: boolean): KeptSelection {
  if (release === null || release === state.release) return state;
  const touched = confirming || !isEverything(state.selection);
  lastRevision += 1;
  const carried = state.carried || previewChanged(state.release, release, touched);
  return { ...state, release, useSelected: [], carried, revision: lastRevision };
}

/** What was said about pages as `preview` shows them. Said about another preview than the kept one, it is dropped. */
export function said(
  state: KeptSelection,
  preview: string | null,
  change: Partial<Pick<KeptSelection, 'selection' | 'useSelected'>>,
): KeptSelection {
  if (preview === null || preview !== state.release) return state;
  lastRevision += 1;
  return { ...state, carried: false, ...change, revision: lastRevision };
}
