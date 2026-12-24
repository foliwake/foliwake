// What the storage graph screen draws, from core's document: which stored objects share a card, the lines between the
// cards and the state each card says. Display only: whether an object is there and why it is kept are core's facts.
// Pure (no React): test/admin-ui/drawn-graph.test.js runs it in node.
//
// Three columns: the pages; what each page is stored as (its record, its body); the images and other files it uses.
// Image copies that the same pages use share one card ("6 of 6 copies"). The records do not say which copies were
// made from one source image, so the card never claims to be one image.
import type { GraphEdge, GraphNode, ObjectRole, StorageGraph } from '../../api/storage-graph-types';

export type CardKind = 'page' | 'entry' | 'record' | ObjectRole;
export type CardState = 'ok' | 'missing' | 'failed' | 'invalid' | 'unchecked' | 'unsupported' | 'absent' | 'none';
export type CardChange = 'added' | 'removed' | 'changed';

export interface Card {
  id: string;
  kind: CardKind;
  column: 0 | 1 | 2;
  members: GraphNode[];
  /** The IDs of the pages that use it. */
  pages: string[];
  /** The title of the page it belongs to: a page or its record only. */
  pageTitle: string | null;
  state: CardState;
  change: CardChange | null;
}

export interface Line {
  id: string;
  from: string;
  to: string;
  removed: boolean;
}

export interface DrawnGraph {
  cards: Card[];
  lines: Line[];
}

/** Objects of these kinds share a card from this many on; image copies always do. */
const GROUP_FROM: Partial<Record<CardKind, number>> = {
  'image-copy': 2,
  'reference-image': 5,
  'data-file': 5,
  companion: 5,
};

const COLUMN: Record<CardKind, Card['column']> = {
  page: 0,
  entry: 1,
  record: 1,
  body: 1,
  markdown: 1,
  'reference-image': 2,
  'image-copy': 2,
  'data-file': 2,
  companion: 2,
  uses: 2,
};

/** The order of the kinds inside a column. */
const KIND_ORDER = Object.keys(COLUMN) as CardKind[];

export const kindOf = (node: GraphNode): CardKind =>
  node.kind === 'object' ? (node.roles?.[0] ?? 'image-copy') : node.kind;

const hasProblem = (node: GraphNode, codes: readonly string[]): boolean =>
  (node.problems ?? []).some((problem) => codes.includes(problem.code));

/** What is wrong with one object, or how far it was checked; the worst first. */
export function stateOf(node: GraphNode): CardState {
  if (node.presence === 'missing') return 'missing';
  if (node.inRelease === false) return 'absent';
  if (hasProblem(node, ['RECORD_INVALID', 'RECORD_INCONSISTENT', 'RECORD_TOO_LARGE', 'MERGE_CONFLICT']))
    return 'invalid';
  if (node.presence === 'failed') return 'failed';
  if (node.presence === 'not-applicable') return 'none';
  return node.presence === 'present' ? 'ok' : node.presence;
}

const WORST: readonly CardState[] = [
  'missing',
  'invalid',
  'failed',
  'absent',
  'unchecked',
  'unsupported',
  'ok',
  'none',
];

const worst = (states: readonly CardState[]): CardState => WORST.find((state) => states.includes(state)) ?? 'none';

/** A state the "Only problems" view keeps. A page an older version did not have yet is no problem of the storage. */
export const isProblem = (state: CardState): boolean => WORST.indexOf(state) <= WORST.indexOf('failed');

interface Uses {
  nodes: GraphNode[];
  edges: (GraphEdge & { removed: boolean })[];
  removed: ReadonlySet<string>;
}

/** The nodes and lines of the release, with those of the release before that it no longer has. */
function everything(graph: StorageGraph): Uses {
  const { diff } = graph;
  const baseNodes = diff?.baseNodes ?? [];
  const edges = graph.edges.map((edge) => ({ ...edge, removed: false }));
  const gone = (diff?.baseEdges ?? []).map((edge) => ({ ...edge, removed: true }));
  const removed = new Set(baseNodes.map((node) => node.id));
  return { nodes: [...graph.nodes, ...baseNodes], edges: [...edges, ...gone], removed };
}

const pageOf = (id: string): string => id.slice(id.indexOf(':') + 1);

/** Node ID → the pages that use it. A page's own record is `entry:<page>`, so every line names its page. */
function pagesByNode({ nodes, edges }: Uses): Map<string, string[]> {
  const pages = new Map<string, Set<string>>(nodes.map((node) => [node.id, new Set()]));
  for (const node of nodes) if (node.kind === 'page' || node.kind === 'entry') pages.get(node.id)!.add(pageOf(node.id));
  for (const { from, to } of edges) if (from.startsWith('entry:')) pages.get(to)?.add(pageOf(from));
  return new Map([...pages].map(([id, of]) => [id, [...of].sort()]));
}

function changeOf(node: GraphNode, graph: StorageGraph, removed: ReadonlySet<string>): CardChange | null {
  if (removed.has(node.id)) return 'removed';
  const nodes = graph.diff?.nodes;
  if (nodes === undefined) return null;
  if (nodes.added.includes(node.id)) return 'added';
  return nodes.changed.some((one) => one.id === node.id) ? 'changed' : null;
}

function cardOf(id: string, members: GraphNode[], pages: string[], change: CardChange | null): Card {
  const kind = kindOf(members[0]!);
  const state = worst(members.map(stateOf));
  return { id, kind, column: COLUMN[kind], members, pages, pageTitle: null, state, change };
}

/** Objects of one kind that the same pages use, and that changed the same way, by their shared key. */
function groupsOf(graph: StorageGraph, all: Uses, pages: Map<string, string[]>) {
  const groups = new Map<string, GraphNode[]>();
  for (const node of all.nodes) {
    const change = changeOf(node, graph, all.removed);
    const key = [kindOf(node), pages.get(node.id)!.join(','), change ?? 'same'].join('|');
    groups.set(key, [...(groups.get(key) ?? []), node]);
  }
  return groups;
}

function cardsOf(graph: StorageGraph, all: Uses): Card[] {
  const pages = pagesByNode(all);
  const cards: Card[] = [];
  for (const [key, members] of groupsOf(graph, all, pages)) {
    const first = members[0]!;
    const change = changeOf(first, graph, all.removed);
    const usedBy = pages.get(first.id)!;
    if (members.length >= (GROUP_FROM[kindOf(first)] ?? Infinity))
      cards.push(cardOf(`group:${key}`, members, usedBy, change));
    else for (const member of members) cards.push(cardOf(member.id, [member], usedBy, change));
  }
  const titles = new Map(all.nodes.map((node) => [node.id, node.label ?? null]));
  for (const card of cards) {
    if (card.kind === 'page' || card.kind === 'entry') card.pageTitle = titles.get(`page:${card.pages[0]}`) ?? null;
  }
  return cards.sort((a, b) => a.column - b.column || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}

/**
 * One line per pair of cards. What a page is stored as (its record, its body, the content release) hangs on the page
 * itself, and what it uses hangs on its record, so lines always run from one column to the next.
 */
function linesOf(all: Uses, cards: readonly Card[]): Line[] {
  const cardOfNode = new Map(cards.flatMap((card) => card.members.map((node) => [node.id, card] as const)));
  const lines = new Map<string, Line>();
  for (const edge of all.edges) {
    const to = cardOfNode.get(edge.to);
    const source = to?.column === 1 && edge.from.startsWith('entry:') ? `page:${pageOf(edge.from)}` : edge.from;
    const from = cardOfNode.get(source);
    if (from === undefined || to === undefined || from.column >= to.column) continue;
    const id = `${from.id}→${to.id}`;
    const before = lines.get(id);
    lines.set(id, { id, from: from.id, to: to.id, removed: edge.removed && (before?.removed ?? true) });
  }
  return [...lines.values()];
}

export function drawnGraph(graph: StorageGraph): DrawnGraph {
  const all = everything(graph);
  const cards = cardsOf(graph, all);
  return { cards, lines: linesOf(all, cards) };
}

/** Only the cards with a problem, and the pages and page records that lead to them. */
export function onlyProblems({ cards, lines }: DrawnGraph): DrawnGraph {
  const kept = new Set(cards.filter((card) => isProblem(card.state)).map((card) => card.id));
  for (const column of [2, 1]) {
    const inColumn = new Set(cards.filter((card) => card.column === column).map((card) => card.id));
    for (const line of lines) if (kept.has(line.to) && inColumn.has(line.to)) kept.add(line.from);
  }
  return {
    cards: cards.filter((card) => kept.has(card.id)),
    lines: lines.filter((line) => kept.has(line.from) && kept.has(line.to)),
  };
}

/** The lines on the way from `id` towards the pages (`to` → `from`) or towards the files, however many steps. */
function follow(lines: readonly Line[], id: string, own: 'from' | 'to', other: 'from' | 'to'): Line[] {
  const next = lines.filter((line) => line[own] === id);
  return [...next, ...next.flatMap((line) => follow(lines, line[other], own, other))];
}

/** What a card leads to: for a page its record, its body and the files its record names. */
export function usedBy({ cards, lines }: DrawnGraph, id: string): Card[] {
  const reached = new Set(follow(lines, id, 'from', 'to').map((line) => line.to));
  return cards.filter((card) => reached.has(card.id));
}

/** What a selected card belongs to: the pages and records that lead to it and the files it leads to, with the lines. */
export function around(lines: readonly Line[], id: string | null): { cards: Set<string>; lines: Set<string> } {
  const near = id === null ? [] : [...follow(lines, id, 'to', 'from'), ...follow(lines, id, 'from', 'to')];
  return { cards: new Set(near.flatMap((line) => [line.from, line.to])), lines: new Set(near.map((line) => line.id)) };
}
