// The one way out of an inspection. Every answer, fresh or kept, passes here: what the site keeps private is hidden,
// and the whole document, as UTF-8 JSON, fits the output limit of the request that gets it. A kept answer is kept
// whole and as read, so it leaves by the rules of the request that finds it.
//
// What is given up when it does not fit: first the comparison (it is then incomplete, and lists nothing), then the
// nodes that no longer fit, with the lines to them (the graph is then truncated). What is said about the rest never is.
import type { BudgetReport, PublicDiff, PublicEdge, PublicNode, StorageGraph } from './graph-json.js';
import { InspectError } from './stop.js';

/** How the caller hides a site's private values. IDs, storage keys, page and item paths passed a grammar and stay. */
export interface Disclosure {
  /** Free text: a title, a content type. */
  text(value: string): string;
  /** A field that holds one name of the source, which may look like a path. */
  name(value: string): string;
}

export interface AnswerRules {
  disclosure: Disclosure;
  outputBytes: number;
  /** For a kept answer: what this request itself used. */
  kept?: BudgetReport['used'];
}

const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

type Item = NonNullable<PublicNode['item']>;

const shownItem = ({ now, ...bound }: Item, { text }: Disclosure): Item =>
  now === undefined ? bound : { ...bound, now: { ...now, title: text(now.title) } };

function shownNode(node: PublicNode, disclosure: Disclosure): PublicNode {
  const { text, name } = disclosure;
  return {
    ...node,
    ...(node.label === undefined ? {} : { label: text(node.label) }),
    ...(node.names === undefined ? {} : { names: node.names.map(name) }),
    ...(node.item === undefined ? {} : { item: shownItem(node.item, disclosure) }),
    ...(node.contentType === undefined ? {} : { contentType: text(node.contentType) }),
  };
}

function shownRelease(release: StorageGraph['release'], { text }: Disclosure): StorageGraph['release'] {
  if (release === null) return null;
  const shown = (value: string | null) => (value === null ? null : text(value));
  const { kind, createdAt, committedAt } = release;
  return { ...release, kind: shown(kind), createdAt: shown(createdAt), committedAt: shown(committedAt) };
}

/** The room left in an answer. */
class Room {
  constructor(private left: number) {}

  /** Takes room for `value` as a member of a list. */
  take(value: unknown): boolean {
    const bytes = bytesOf(value) + 1; // the comma
    if (bytes > this.left) return false;
    this.left -= bytes;
    return true;
  }
}

const emptyDiff = (diff: PublicDiff, state: PublicDiff['state']): PublicDiff => ({
  ...diff,
  state,
  nodes: { added: [], removed: [], changed: [] },
  edges: { added: [], removed: [] },
  baseNodes: [],
  baseEdges: [],
});

/** The drawing of an answer, or the part of it that fits. */
interface Drawing {
  nodes: PublicNode[];
  edges: PublicEdge[];
  whole: boolean;
}

function drawingIn(room: Room, graph: StorageGraph, disclosure: Disclosure): Drawing {
  const nodes: PublicNode[] = [];
  for (const node of graph.nodes) {
    const shown = shownNode(node, disclosure);
    if (!room.take(shown)) break;
    nodes.push(shown);
  }
  const drawn = new Set(nodes.map((node) => node.id));
  const edges: PublicEdge[] = [];
  for (const edge of graph.edges) {
    if (!drawn.has(edge.from) || !drawn.has(edge.to)) continue;
    if (!room.take(edge)) break;
    edges.push(edge);
  }
  return { nodes, edges, whole: nodes.length === graph.nodes.length && edges.length === graph.edges.length };
}

/** The comparison when all of it fits beside a whole drawing; else an incomplete one. */
function diffIn(room: Room, diff: PublicDiff, whole: boolean, disclosure: Disclosure): PublicDiff {
  if (diff.state !== 'complete') return diff;
  const shown = { ...diff, baseNodes: diff.baseNodes.map((node) => shownNode(node, disclosure)) };
  return whole && room.take(shown) ? shown : emptyDiff(diff, 'incomplete');
}

type GraphCoverage = StorageGraph['coverage']['graph'];

/** The coverage of a drawing that was cut here. A graph that was not whole before keeps its own reason. */
function cutCoverage(graph: GraphCoverage, { nodes, edges, whole }: Drawing): GraphCoverage {
  if (whole) return graph;
  const problems = nodes.filter((node) => node.problems !== undefined).length;
  const counts = { nodes: nodes.length, edges: edges.length, problems };
  if (graph.state !== 'complete') return { ...graph, ...counts };
  return { state: 'truncated', ...counts, stoppedBy: 'output-size' };
}

/** Everything but the lists, as long as it can be: what must fit for there to be an answer. */
function envelopeOf(answer: StorageGraph): StorageGraph {
  const { coverage, diff } = answer;
  const graph = { ...coverage.graph, state: 'incomplete', stoppedBy: 'output-size' } as const;
  const longest = { ...coverage, graph, diff: { state: 'not-requested' } } as const;
  const parts = diff === undefined ? {} : { diff: emptyDiff(diff, 'not-requested') };
  return { ...answer, nodes: [], edges: [], ...parts, coverage: longest };
}

/** What an answer needs for itself, beside its pages: the envelope of one, with long numbers, is under 3 KiB. */
const ENVELOPE_BYTES = 3 * 1024;
const SELECTOR_BYTES = 140;

function tooSmall(limit: number): InspectError {
  const message = `limit outputBytes: ${limit} is too small for an answer about these pages`;
  return new InspectError('INSPECT_LIMIT', message, { limit: 'outputBytes' });
}

/** Refuses, before anything is read, an output limit that not even an empty answer about `selectors` fits. */
export function requireRoom(outputBytes: number, selectors: readonly unknown[]): void {
  const named = selectors.reduce<number>((sum, selector) => sum + bytesOf(selector) + SELECTOR_BYTES, 0);
  if (outputBytes < ENVELOPE_BYTES + named) throw tooSmall(outputBytes);
}

/** The answer as this request may see it, within its output limit. */
export function publicAnswer(read: StorageGraph, { disclosure, outputBytes, kept }: AnswerRules): StorageGraph {
  const request = kept === undefined ? {} : { cached: true, request: { used: kept } };
  const answer = { ...read, ...request, release: shownRelease(read.release, disclosure) };
  const left = outputBytes - bytesOf(envelopeOf(answer));
  if (left < 0) throw tooSmall(outputBytes);
  const room = new Room(left);
  const drawing = drawingIn(room, answer, disclosure);
  const diff = answer.diff === undefined ? null : diffIn(room, answer.diff, drawing.whole, disclosure);
  const coverage = {
    ...answer.coverage,
    graph: cutCoverage(answer.coverage.graph, drawing),
    ...(diff === null ? {} : { diff: { state: diff.state } }),
  };
  return { ...answer, nodes: drawing.nodes, edges: drawing.edges, ...(diff === null ? {} : { diff }), coverage };
}
