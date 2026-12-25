// Which pages an inspection draws. A page is asked for by ID or by path; paths are turned into IDs, and from then on
// everything works on IDs, so a moved page is one page. The selected release answers first. A path it does not have
// is looked up in the release it is compared with, once that one was read, and the ID found there is looked up again
// in the selected one. What could not be read answers `unknown`, never `unresolved` or `not-in-release`.
import type { ReleaseGraph } from './graph-build.js';
import { type GraphNode, graphNode, pageId } from './graph-model.js';
import type { PageLookup, ReleaseContent } from './release-content.js';

export type PageSelector = { id: string } | { path: string };

/** `unknown`: a record or an entry could not be read, so nothing can be said about the page. */
export type SelectorStatus = 'resolved' | 'not-in-release' | 'unresolved' | 'unknown';

export interface ResolvedSelector {
  given: PageSelector;
  pageId: string | null;
  status: SelectorStatus;
}

/** The answer while, or when, the selected release's record could not be read. */
export function unknownSelectors(asked: readonly PageSelector[]): ResolvedSelector[] {
  return asked.map((given) => ({ given, pageId: 'id' in given ? given.id : null, status: 'unknown' }));
}

/** Whose page a selector names in a release: an ID, `absent`, or `unreadable`. */
type Named = { id: string } | 'absent' | 'unreadable';

function namedIn(given: PageSelector, release: ReleaseContent): Named {
  if ('id' in given) return given;
  const read = release.at(given.path);
  if (read.status === 'absent') return 'absent';
  if (read.status === 'known') return { id: read.entry.page_id };
  return read.pageId === null ? 'unreadable' : { id: read.pageId };
}

const STATUS_OF_PAGE = { known: 'resolved', absent: 'not-in-release', unreadable: 'unknown' } as const;

/** The pages of one inspection, as the selected release has them. */
export class Selection {
  /** Page ID → what the selected release says about it, once each, in the order found. */
  readonly pages = new Map<string, PageLookup>();
  readonly #named: Named[];

  constructor(
    private readonly asked: readonly PageSelector[],
    private readonly selected: ReleaseContent,
    /** Whether a release before is still to be asked for the paths this one does not have. */
    private pending: boolean,
  ) {
    this.#named = asked.map((given) => namedIn(given, selected));
  }

  /** Looks up the pages named and not looked up yet, in the selected release; the seeds to draw. Null: stopped. */
  async seeds(graph: ReleaseGraph): Promise<GraphNode[] | null> {
    const ids = this.#named.flatMap((named) => (typeof named === 'string' ? [] : [named.id]));
    const fresh = new Set(ids.filter((id) => !this.pages.has(id)));
    if (fresh.size === 0) return [];
    const found = await graph.work(this.selected.pages(fresh));
    if (found === null) return null;
    for (const id of fresh) this.pages.set(id, found.get(id)!);
    return [...fresh].map((id) => pageNode(id, found.get(id)!));
  }

  /** The release before was read: the paths the selected release does not have are named by it. */
  askBefore(base: ReleaseContent): void {
    this.pending = false;
    for (const [i, given] of this.asked.entries()) {
      if (this.#named[i] === 'absent') this.#named[i] = namedIn(given, base);
    }
  }

  get selectors(): ResolvedSelector[] {
    return this.asked.map((given, i) => {
      const named = this.#named[i]!;
      if (typeof named === 'string') return { given, pageId: null, status: this.#statusWithoutPage(named) };
      const page = this.pages.get(named.id);
      return { given, pageId: named.id, status: page === undefined ? 'unknown' : STATUS_OF_PAGE[page.status] };
    });
  }

  #statusWithoutPage(named: 'absent' | 'unreadable'): SelectorStatus {
    return named === 'absent' && !this.pending ? 'unresolved' : 'unknown';
  }

  /** Whether every page asked for is known or known to be absent. */
  get whole(): boolean {
    return this.selectors.every(({ status }) => status !== 'unknown');
  }

  /** Whether a path asked for holds something in the selected release that cannot be read. */
  get unreadableHere(): boolean {
    return this.asked.some((given) => namedIn(given, this.selected) === 'unreadable');
  }
}

/** A page of a release: one it does not have is a node too, and so is one whose record cannot be read. */
export function pageNode(id: string, found: PageLookup): GraphNode {
  const node = graphNode({ id: pageId(id), kind: 'page', column: 0, label: id });
  if (found.status === 'absent') {
    node.inRelease = false;
    node.problems.add('PAGE_NOT_IN_RELEASE');
  }
  if (found.status === 'unreadable') {
    node.path = found.path;
    node.inRelease = found.path === null ? null : true;
    node.problems.add('RECORD_INVALID');
  }
  if (found.status === 'known') {
    node.label = found.page.entry.metadata.title ?? id;
    node.path = found.page.path;
    node.inRelease = true;
    node.entry = found.page.entry;
  }
  return node;
}

/** A page a release does not have is named by the other release, when that one has it. */
export function nameByOther(node: GraphNode, other: PageLookup | undefined): void {
  if (node.inRelease !== false || other?.status !== 'known') return;
  node.label = other.page.entry.metadata.title ?? node.label;
  node.path = other.page.path;
}
