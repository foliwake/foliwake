// The comparison with the release before. It is optional, so it comes after the selected release is drawn, runs in a
// phase of its own with a share of the time, and whatever goes wrong with the older release costs the comparison only:
// a record that fails, hangs or cannot be read leaves the graph, its checks and "kept by" as they are.
//
// A comparison is given only when both sides are whole. Until then its state says why there is none: `unavailable`
// (the release before could not be read, or there is none) or `incomplete` (something in either could not).
import { validRedirectManifest } from '@foliwake/release-formats/redirect-object';
import type { Channel } from '../publish/records.js';
import type { InspectStorage } from './boundary.js';
import type { ReleaseGraph } from './graph-build.js';
import { diffGraphs, noChange } from './graph-diff.js';
import { pageId } from './graph-model.js';
import type { BuildState } from './graph-state.js';
import { type PhaseQueue, withinPhase } from './lanes.js';
import type { RecordMemory } from './record-memory.js';
import { type PageLookup, ReleaseContent, contentKey, releaseContentOf } from './release-content.js';
import { readSiteRelease } from './release-resolve.js';
import { type Selection, nameByOther, pageNode } from './selectors.js';
import { InspectError, InspectStop } from './stop.js';

export interface ComparisonContext {
  site: string;
  channel: Channel;
  /** The release before; null: there is none. */
  parent: string | null;
  redirects: unknown;
  storage: InspectStorage;
  memory: RecordMemory;
  /** The phase of the comparison. */
  queue: PhaseQueue;
  /** The selected release's graph, drawn already, and the pages asked for. */
  graph: ReleaseGraph;
  selection: Selection;
  /** An empty graph of another release, under the phase of the comparison. */
  newGraph(release: ReleaseContent): ReleaseGraph;
  /** Told of everything in the release before that cannot be used. */
  onUnusable(): void;
  write(write: (state: BuildState) => void): void;
}

/** The content of the release before; the selected one itself when they share it; null: it cannot be used. */
async function readBase(context: ComparisonContext, parent: string) {
  const { channel, storage, graph } = context;
  const record = await readSiteRelease(context, parent);
  if (record === null) return null;
  const { redirects } = record;
  if (contentKey(channel, record.content_release) === graph.release.key) {
    return { content: graph.release, redirects };
  }
  const read = await storage.contentRelease(channel, record.content_release);
  const content = releaseContentOf(channel, read, context.onUnusable);
  return content instanceof ReleaseContent ? { content, redirects } : null;
}

async function baseOrNull(context: ComparisonContext, parent: string) {
  try {
    return await withinPhase(context.queue, readBase(context, parent));
  } catch (error) {
    if (error instanceof InspectStop || error instanceof InspectError) return null;
    throw error;
  }
}

/** Draws, in the selected release, the pages only the release before could name. */
async function completeSelection({ graph, selection, write }: ComparisonContext, base: ReleaseContent): Promise<void> {
  selection.askBefore(base);
  const seeds = await selection.seeds(graph);
  if (seeds !== null && seeds.length > 0) await graph.expand(seeds);
  write((state) => (state.selectors = selection.selectors));
}

/** What the release before says about the drawn pages: one pass over it, under the comparison's own limits. */
async function pagesBefore({ graph, selection }: ComparisonContext, before: ReleaseGraph) {
  if (before === graph) return selection.pages;
  return before.work(before.release.pages(new Set(selection.pages.keys())));
}

/** Names the pages the selected release does not have by the release before. */
function nameAbsent({ graph, write }: ComparisonContext, pages: ReadonlyMap<string, PageLookup>): void {
  write(() => {
    for (const [id, page] of pages) {
      const node = graph.nodes.get(pageId(id));
      if (node !== undefined) nameByOther(node, page);
    }
  });
}

/** Draws the same pages in the release before. */
async function drawBefore(
  { selection }: ComparisonContext,
  before: ReleaseGraph,
  pages: ReadonlyMap<string, PageLookup>,
) {
  const seeds = [...pages].map(([id, page]) => {
    const node = pageNode(id, page);
    nameByOther(node, selection.pages.get(id));
    return node;
  });
  await before.expand(seeds);
}

function sameTable(a: unknown, b: unknown) {
  if (a === undefined || b === undefined) return a === b;
  if (!validRedirectManifest(a) || !validRedirectManifest(b)) return false;
  return a.digest === b.digest && a.format === b.format && a.rows === b.rows && a.bytes === b.bytes;
}

/** Compares with the release before; its content when it was read, for the scans that follow. */
export async function compareWithBefore(context: ComparisonContext): Promise<ReleaseContent | null> {
  const { parent, graph, selection, write } = context;
  write((state) => (state.diff = { state: 'unavailable', base: parent, value: noChange() }));
  const prior = parent === null ? null : await baseOrNull(context, parent);
  if (!prior) return null;
  const { content: base, redirects } = prior;
  write((state) => (state.diff.state = 'incomplete'));
  await completeSelection(context, base);
  const same = base === graph.release && sameTable(redirects, context.redirects);
  const before = same ? graph : context.newGraph(base);
  const pages = await pagesBefore(context, before);
  if (pages === null) return base;
  nameAbsent(context, pages);
  if (!graph.complete || !selection.whole) return base;
  if (before !== graph) {
    await drawBefore(context, before, pages);
    try {
      await withinPhase(context.queue, before.redirects(context.storage, redirects));
    } catch (error) {
      if (error instanceof InspectStop) return base;
      throw error;
    }
  }
  const value = diffGraphs(before, graph);
  if (value !== null) write((state) => (state.diff = { ...state.diff, state: 'complete', value }));
  return base;
}
