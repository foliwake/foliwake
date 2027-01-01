// What a person has said about publishing a site's pages, kept while the dashboard runs, and the identity every part
// of one publication decision carries. Another screen (the storage graph, History) takes the Pages screen away; coming
// back must find exactly what was said, or a person would publish pages they had excluded.
//
// It is kept as said for as long as the preview it was said about is the one under review: also a page that cannot be
// published just now (another operator put it live, the site has a problem) keeps its tick or its exclusion, because
// it may be publishable again in the same preview. What can be published now is computed from it (publishableNow) and
// never written back. Only another preview starts it anew, and while the screen is open that is shown only to a person
// who has chosen nothing, or who asks for it (newer-preview.tsx).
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
  /** A new preview reset it after it was changed by hand, and nobody has answered that yet. */
  cleared: boolean;
  /** Another number after everything that is said, never used again: it tells an answer to an older question. */
  revision: number;
}

/** One publication decision: whose pages, in which reviewed preview, by which words. */
export interface Decision {
  site: string;
  preview: string | null;
  /** The live release that the person saw: the publication replaces that one and no other. */
  live: string | null;
  revision: number;
}

export const sameDecision = (one: Decision, other: Decision): boolean =>
  one.site === other.site &&
  one.preview === other.preview &&
  one.live === other.live &&
  one.revision === other.revision;

const keptBySite = new Map<string, KeptSelection>();
let lastRevision = 0;

function fresh(release: string | null, cleared: boolean): KeptSelection {
  lastRevision += 1;
  return { release, selection: everything(), useSelected: [], cleared, revision: lastRevision };
}

export function keep(site: string, state: KeptSelection): KeptSelection {
  keptBySite.set(site, state);
  return state;
}

/** The selection of a site: the kept one, else every page to publish. The same object until it changes. */
export const keptSelection = (site: string): KeptSelection => keptBySite.get(site) ?? keep(site, fresh(null, false));

/** Every page to publish again, at the person's word. */
export const startedAnew = (state: KeptSelection): KeptSelection => fresh(state.release, false);

/**
 * The selection once `release` is the preview under review. Null (not read yet, or none) says nothing about it.
 * `confirming`: a confirmation of it was open.
 */
export function withPreview(state: KeptSelection, release: string | null, confirming: boolean): KeptSelection {
  if (release === null || release === state.release) return state;
  const touched = confirming || !isEverything(state.selection);
  return fresh(release, state.cleared || previewChanged(state.release, release, touched));
}

/** What was said about pages as `preview` shows them. Said about another preview than the kept one, it is dropped. */
export function said(
  state: KeptSelection,
  preview: string | null,
  change: Partial<Pick<KeptSelection, 'selection' | 'useSelected'>>,
): KeptSelection {
  if (preview === null || preview !== state.release) return state;
  lastRevision += 1;
  return { ...state, cleared: false, ...change, revision: lastRevision };
}
