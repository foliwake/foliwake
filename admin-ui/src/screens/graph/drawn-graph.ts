// What the storage graph screen draws, from core's document: which stored objects share a card, the lines between the
// cards and the state each card says. Display only: whether an object is there and why it is kept are core's facts.
// Pure (no React): test/admin-ui/drawn-graph.test.js runs it in node.
//
// Three columns: the pages; what each page is stored as (its record, its body); the images and other files it uses.
// Image copies that the same pages use share one card ("6 of 6 copies"). The records do not say which copies were
// made from one source image, so the card never claims to be one image.
//
// A picture of the media catalog is one card: the version pages are bound to, and with it its private original, whose
// state is the state of the card. Many pictures that the same pages use share one, as copies do.
//
// In a comparison, what pages use now and what they used in the version before are two sets, and stay two: objects
// share a card only when both agree, a line says which of them it is from, and no list mixes them.
import type { GraphDiff, GraphEdge, GraphNode, ObjectRole, StorageGraph } from '../../api/storage-graph-types';

/** `asset-uses`: the uses record of catalog pictures; `uses`: that of collection entries. */
export type CardKind = 'page' | 'entry' | 'record' | 'item' | 'asset-uses' | ObjectRole;
export type CardState =
  'ok' | 'missing' | 'replaced' | 'failed' | 'invalid' | 'unchecked' | 'unsupported' | 'absent' | 'none';
export type CardChange = 'added' | 'removed' | 'changed';

export interface Card {
  id: string;
  kind: CardKind;
  column: 0 | 1 | 2;
  members: GraphNode[];
  /** The IDs of the pages that use it now. */
  pages: string[];
  /** The IDs of the pages that used it in the version before and do not use it now. */
  pagesBefore: string[];
  /** The title of the page it belongs to: a page or its record only. */
  pageTitle: string | null;
  state: CardState;
  change: CardChange | null;
}

export interface Line {
  id: string;
  from: string;
  to: string;
  /** `added`: only now; `removed`: only in the version before; null: in both, or nothing is compared. */
  change: 'added' | 'removed' | null;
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
  item: 6,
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
  item: 2,
  original: 2,
  uses: 2,
  'asset-uses': 2,
};

/** The order of the kinds inside a column. */
const KIND_ORDER = Object.keys(COLUMN) as CardKind[];

const ASSET_USES = 'bindings/v1/assets/uses/';

export function kindOf(node: GraphNode): CardKind {
  if (node.kind !== 'object') return node.kind;
  return node.key?.startsWith(ASSET_USES) ? 'asset-uses' : (node.roles?.[0] ?? 'image-copy');
}

const hasProblem = (node: GraphNode, codes: readonly string[]): boolean =>
  (node.problems ?? []).some((problem) => codes.includes(problem.code));

/** What is wrong with one object, or how far it was checked; the worst first. */
export function stateOf(node: GraphNode): CardState {
  if (node.presence === 'missing') return 'missing';
  if (hasProblem(node, ['OBJECT_SIZE_DIFFERS'])) return 'replaced';
  if (node.inRelease === false) return 'absent';
  if (hasProblem(node, ['RECORD_INVALID', 'RECORD_INCONSISTENT', 'RECORD_TOO_LARGE', 'MERGE_CONFLICT']))
    return 'invalid';
  if (node.presence === 'failed') return 'failed';
  if (node.presence === 'not-applicable') return 'none';
  return node.presence === 'present' ? 'ok' : node.presence;
}

const WORST: readonly CardState[] = [
  'missing',
  'replaced',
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

type EdgeChange = Line['change'];

/**
 * The comparison, when it says everything: a complete one that gives every removed node and line it lists. From a part
 * of them nobody can say who used what before, so then nothing is compared.
 */
export function comparisonOf({ diff }: StorageGraph): GraphDiff | null {
  if (diff?.state !== 'complete') return null;
  const { nodes, edges, baseNodes, baseEdges } = diff;
  return nodes.removed.length === baseNodes.length && edges.removed.length === baseEdges.length ? diff : null;
}

interface Everything {
  nodes: GraphNode[];
  edges: { kind: GraphEdge['kind']; from: string; to: string; change: EdgeChange }[];
  /** Node ID → how the node changed. */
  changes: ReadonlyMap<string, CardChange>;
}

function changesOf(diff: GraphDiff | null): Map<string, CardChange> {
  const changes = new Map<string, CardChange>();
  for (const { id } of diff?.nodes.changed ?? []) changes.set(id, 'changed');
  for (const id of diff?.nodes.added ?? []) changes.set(id, 'added');
  for (const { id } of diff?.baseNodes ?? []) changes.set(id, 'removed');
  return changes;
}

/** The nodes and lines of the release, with those only the version before had. */
function everything(graph: StorageGraph): Everything {
  const diff = comparisonOf(graph);
  const added = new Set(diff?.edges.added);
  const change = (id: string): EdgeChange => (added.has(id) ? 'added' : null);
  const now = graph.edges.map(({ id, kind, from, to }) => ({ kind, from, to, change: change(id) }));
  const gone = (diff?.baseEdges ?? []).map(({ kind, from, to }) => ({ kind, from, to, change: 'removed' as const }));
  return { nodes: [...graph.nodes, ...(diff?.baseNodes ?? [])], edges: [...now, ...gone], changes: changesOf(diff) };
}

const pageOf = (id: string): string => id.slice(id.indexOf(':') + 1);

/** The pages that use a node now, and those that used it in the version before. */
class PagesOf {
  readonly now = new Set<string>();
  readonly before = new Set<string>();

  add(page: string, change: EdgeChange): void {
    if (change !== 'removed') this.now.add(page);
    if (change !== 'added') this.before.add(page);
  }

  /** Nodes with the same key are used alike, now and before. */
  get key(): string {
    return `${[...this.now].sort().join(',')}|${[...this.before].sort().join(',')}`;
  }
}

/** Node ID → its pages. A page's own record is `entry:<page>`, so every line names its page. */
function pagesByNode({ nodes, edges, changes }: Everything): Map<string, PagesOf> {
  const pages = new Map(nodes.map((node) => [node.id, new PagesOf()]));
  for (const { id, kind } of nodes) {
    const change = changes.get(id);
    const own = change === 'changed' || change === undefined ? null : change;
    if (kind === 'page' || kind === 'entry') pages.get(id)!.add(pageOf(id), own);
  }
  for (const { from, to, change } of edges) if (from.startsWith('entry:')) pages.get(to)?.add(pageOf(from), change);
  return pages;
}

/** The stored objects a card stands for: of a catalog picture, its private original. */
export const storedOf = ({ members }: Card): GraphNode[] => members.filter((node) => node.key !== undefined);

/** The catalog versions a card stands for, when it stands for any. */
export const versionsOf = ({ members }: Card): GraphNode[] => members.filter((node) => node.item !== undefined);

function cardOf(id: string, members: GraphNode[], pages: PagesOf, change: CardChange | null): Card {
  const kind = kindOf(members[0]!);
  return {
    id,
    kind,
    column: COLUMN[kind],
    members,
    pages: [...pages.now].sort(),
    pagesBefore: [...pages.before].filter((page) => !pages.now.has(page)).sort(),
    pageTitle: null,
    state: worst(members.map(stateOf)),
    change,
  };
}

/**
 * Item node ID → its private originals in the release shown: one, or two when its records contradict each other; for a
 * version only the release before used, those it had there. The same bytes may stand behind two versions, and then in
 * both cards. An original that is in none stands for itself.
 */
function originalsOf({ nodes, edges, changes }: Everything): Map<string, GraphNode[]> {
  const originals = new Map(nodes.filter((node) => kindOf(node) === 'original').map((node) => [node.id, node]));
  const ofItem = new Map<string, GraphNode[]>();
  for (const { kind, from, to, change } of edges) {
    const original = originals.get(to);
    const isElsewhere = change === 'removed' && changes.get(from) !== 'removed';
    if (kind !== 'original' || original === undefined || isElsewhere) continue;
    ofItem.set(from, [...new Set([...(ofItem.get(from) ?? []), original])]);
  }
  return ofItem;
}

/** Objects of one kind that the same pages use and used, and that changed the same way, by their shared key. */
function groupsOf(
  all: Everything,
  pages: ReadonlyMap<string, PagesOf>,
  inOthers: ReadonlySet<GraphNode>,
): Map<string, GraphNode[]> {
  const groups = new Map<string, GraphNode[]>();
  for (const node of all.nodes) {
    if (inOthers.has(node)) continue;
    const key = [kindOf(node), pages.get(node.id)!.key, all.changes.get(node.id) ?? 'same'].join('|');
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [node]);
    else group.push(node);
  }
  return groups;
}

function cardsOf(all: Everything): Card[] {
  const pages = pagesByNode(all);
  const cards: Card[] = [];
  const originals = originalsOf(all);
  const whole = (node: GraphNode) => [node, ...(originals.get(node.id) ?? [])];
  for (const [key, members] of groupsOf(all, pages, new Set([...originals.values()].flat()))) {
    const first = members[0]!;
    const usedBy = pages.get(first.id)!;
    const change = all.changes.get(first.id) ?? null;
    const grouped = members.length >= (GROUP_FROM[kindOf(first)] ?? Infinity);
    if (grouped) cards.push(cardOf(`group:${key}`, [...new Set(members.flatMap(whole))], usedBy, change));
    else for (const member of members) cards.push(cardOf(member.id, whole(member), usedBy, change));
  }
  const titles = new Map(all.nodes.map((node) => [node.id, node.label ?? null]));
  for (const card of cards) {
    const own = card.kind === 'page' || card.kind === 'entry';
    if (own) card.pageTitle = titles.get(`page:${pageOf(card.id)}`) ?? null;
  }
  return cards.sort((a, b) => a.column - b.column || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}

/** The pictures a card stands for, each as a card of its own: what is true of one is said of that one only. */
export function picturesOf(card: Card, graph: StorageGraph): Card[] {
  const originals = originalsOf(everything(graph));
  const pictures = versionsOf(card).map((node) => {
    const members = [node, ...(originals.get(node.id) ?? [])];
    return { ...card, id: node.id, members, state: worst(members.map(stateOf)) };
  });
  return pictures.sort((a, b) => Number(isProblem(b.state)) - Number(isProblem(a.state)));
}

/** A line is in both versions unless every use it stands for is only in one of them. */
const eitherChange = (one: EdgeChange, other: EdgeChange): EdgeChange => (one === other ? one : null);

/**
 * One line per pair of cards. What a page is stored as (its record, its body, the content release) hangs on the page
 * itself, and what it uses hangs on its record, so lines always run from one column to the next.
 */
function linesOf(all: Everything, cards: readonly Card[]): Line[] {
  const cardOfNode = new Map(cards.flatMap((card) => card.members.map((node) => [node.id, card] as const)));
  const lines = new Map<string, Line>();
  for (const edge of all.edges) {
    const to = cardOfNode.get(edge.to);
    const source = to?.column === 1 && edge.from.startsWith('entry:') ? `page:${pageOf(edge.from)}` : edge.from;
    const from = cardOfNode.get(source);
    if (from === undefined || to === undefined || from.column >= to.column) continue;
    const id = `${from.id}→${to.id}`;
    const known = lines.get(id);
    const change = known === undefined ? edge.change : eitherChange(known.change, edge.change);
    lines.set(id, { id, from: from.id, to: to.id, change });
  }
  return [...lines.values()];
}

export function drawnGraph(graph: StorageGraph): DrawnGraph {
  const all = everything(graph);
  const cards = cardsOf(all);
  return { cards, lines: linesOf(all, cards) };
}

const isNow = (line: Line): boolean => line.change !== 'removed';

/** Only the cards with a problem, and the pages and page records that lead to them now. */
export function onlyProblems({ cards, lines }: DrawnGraph): DrawnGraph {
  const kept = new Set(cards.filter((card) => isProblem(card.state)).map((card) => card.id));
  const now = lines.filter(isNow);
  for (const column of [2, 1]) {
    const inColumn = new Set(cards.filter((card) => card.column === column).map((card) => card.id));
    for (const line of now) if (kept.has(line.to) && inColumn.has(line.to)) kept.add(line.from);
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

/** What a page leads to (its record, its body, the files its record names), and what it led to before only. */
export interface PageUses {
  now: Card[];
  before: Card[];
}

export function usesOf({ cards, lines }: DrawnGraph, id: string): PageUses {
  const reached = (over: readonly Line[]) => new Set(follow(over, id, 'from', 'to').map((line) => line.to));
  const now = reached(lines.filter(isNow));
  const ever = reached(lines);
  return {
    now: cards.filter((card) => now.has(card.id)),
    before: cards.filter((card) => ever.has(card.id) && !now.has(card.id)),
  };
}

/** What a selected card belongs to: the pages and records that lead to it and the files it leads to, with the lines. */
export function around(lines: readonly Line[], id: string | null): { cards: Set<string>; lines: Set<string> } {
  const near = id === null ? [] : [...follow(lines, id, 'to', 'from'), ...follow(lines, id, 'from', 'to')];
  return { cards: new Set(near.flatMap((line) => [line.from, line.to])), lines: new Set(near.map((line) => line.id)) };
}
