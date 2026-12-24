// Which pages an inspection draws. A page is asked for by ID or by path; paths are turned into IDs once, and from
// then on everything works on IDs, so a moved page is one page. A path the selected release does not have is looked
// up in the release it is compared with, and the ID found there is looked up again in the selected one.
import type { PageOf, ReleaseContent } from './release-content.js';
import { type GraphNode, graphNode, pageId } from './graph-model.js';

export type PageSelector = { id: string } | { path: string };

/** `unknown`: the release's record could not be read, so nothing can be said about the page. */
export type SelectorStatus = 'resolved' | 'not-in-release' | 'unresolved' | 'unknown';

export interface ResolvedSelector {
  given: PageSelector;
  pageId: string | null;
  status: SelectorStatus;
}

export interface Selection {
  selectors: ResolvedSelector[];
  /** The page IDs to draw, once each, in the order asked. */
  ids: string[];
}

function idOf(selector: PageSelector, selected: ReleaseContent, base: ReleaseContent | null): string | null {
  if ('id' in selector) return selector.id;
  return selected.at(selector.path)?.page_id ?? base?.at(selector.path)?.page_id ?? null;
}

export function resolveSelectors(
  asked: readonly PageSelector[],
  selected: ReleaseContent,
  base: ReleaseContent | null,
): Selection {
  const pageIds = asked.map((selector) => idOf(selector, selected, base));
  const ids = [...new Set(pageIds.filter((id): id is string => id !== null))];
  const present = selected.pages(new Set(ids));
  const statusOf = (id: string | null): SelectorStatus => {
    if (id === null) return 'unresolved';
    return present.has(id) ? 'resolved' : 'not-in-release';
  };
  const selectors = asked.map((given, i) => ({ given, pageId: pageIds[i]!, status: statusOf(pageIds[i]!) }));
  return { selectors, ids };
}

/** The answer when the selected release's record could not be read. */
export function unknownSelectors(asked: readonly PageSelector[]): ResolvedSelector[] {
  return asked.map((given) => ({ given, pageId: 'id' in given ? given.id : null, status: 'unknown' }));
}

function pageNode(id: string, page: PageOf | undefined, elsewhere: PageOf | undefined): GraphNode {
  const shown = page ?? elsewhere;
  const node = graphNode({ id: pageId(id), kind: 'page', column: 0 });
  node.label = shown?.entry.metadata.title ?? id;
  node.path = shown?.path ?? null;
  node.inRelease = page !== undefined;
  node.entry = page?.entry ?? null;
  if (page === undefined) node.problems.add('PAGE_NOT_IN_RELEASE');
  return node;
}

/**
 * A page node per ID, in `release`. A page the release does not have is a node too (`inRelease` false), named by the
 * other release when it is there.
 */
export function pageSeeds(ids: readonly string[], release: ReleaseContent, other: ReleaseContent | null): GraphNode[] {
  const wanted = new Set(ids);
  const here = release.pages(wanted);
  const there = other === null ? new Map<string, PageOf>() : other.pages(wanted);
  return ids.map((id) => pageNode(id, here.get(id), there.get(id)));
}
