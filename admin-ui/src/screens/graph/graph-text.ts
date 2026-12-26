// The words of the storage graph screen: what a card is and how it is, why an object is kept, and what was not
// checked. Presence, "kept by" and "not checked" mean exactly what core's document means by them: an object that was
// not checked is never called missing, and nothing is ever called unused. Pure: test/admin-ui/drawn-graph.test.js.
import type { GraphCoverage, GraphNode, RetentionKind, StopReason, StorageGraph } from '../../api/storage-graph-types';
import { type Card, type CardKind, type CardState, comparisonOf, storedOf, versionsOf } from './drawn-graph';
import { itemConsequences, itemOverline, itemProblemText, itemTitle } from './graph-item-text';

export const COLUMN_TITLES = ['Page', 'Its record and body', 'Images and other files'] as const;

const KIND_NAMES: Record<CardKind, [string, string]> = {
  page: ['Page', 'pages'],
  entry: ['Page record', 'page records'],
  record: ['Release record', 'release records'],
  body: ['Body', 'bodies'],
  markdown: ['Markdown source', 'Markdown sources'],
  'image-copy': ['Image copy', 'image copies'],
  'reference-image': ['Reference image', 'reference images'],
  'data-file': ['Data file', 'data files'],
  companion: ['Prepared file', 'prepared files'],
  item: ['Catalog picture', 'catalog pictures'],
  original: ['Private original', 'private originals'],
  uses: ['Private uses record', 'private uses records'],
  'asset-uses': ['Private uses record', 'private uses records'],
};

const KIND_NOTES: Partial<Record<CardKind, string>> = {
  page: 'A page of the site, by its ID. It is stored as its record and its body.',
  entry: 'What the release says about this page. It is a part of the content release record, not a file of its own.',
  record: 'The list of every page of the release, with what each one uses. All pages of the release share it.',
  body: 'The HTML of the page.',
  markdown: 'The Markdown the preview was made from.',
  'image-copy': 'Stored sizes and formats of images.',
  'reference-image': 'An image of the site code that the page shows.',
  'data-file': 'A file the page links to.',
  companion: 'A file prepared next to a data file, for example a zip of it.',
  item: 'A picture of the media catalog, at the version the page was built with.',
  original: 'The file behind a version of a catalog picture. Private: visitors get copies made from it.',
  uses: 'Which collection entries the page was made from. Private: never served.',
  'asset-uses': 'Which catalog pictures the page was made from, and how it names them. Private: never served.',
};

export const kindName = (kind: CardKind): string => KIND_NAMES[kind][0];
export const kindNote = (kind: CardKind): string | null => KIND_NOTES[kind] ?? null;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const lastPart = (text: string): string => text.slice(text.lastIndexOf('/') + 1);

/** `abcdef12….webp`: a stored name short enough for a card; the panel shows it whole. */
export function shortKey(key: string): string {
  const name = lastPart(key);
  const [, hash, rest] = /^(?:cr_)?([0-9a-f]{8})[0-9a-f]*(.*)$/.exec(name) ?? [];
  return hash === undefined ? name : `${hash}…${rest}`;
}

const capital = (text: string): string => text[0]!.toUpperCase() + text.slice(1);

export function cardTitle(card: Card): string {
  const first = card.members[0]!;
  if (card.pageTitle !== null) return card.pageTitle;
  if (first.item && versionsOf(card).length === 1) return itemTitle(first.item, first.names);
  if (card.members.length > 1) return capital(KIND_NAMES[card.kind][1]);
  if (first.names?.length) return lastPart(first.names[0]!);
  return kindName(card.kind);
}

export function sizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(bytes < 10_000 ? 1 : 0)} kB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** The size of what was found; null while nothing has a size. */
export function sizeOf(members: readonly GraphNode[]): string | null {
  const sizes = members.map((node) => node.size).filter((size): size is number => typeof size === 'number');
  return sizes.length === 0 ? null : sizeText(sizes.reduce((sum, size) => sum + size, 0));
}

const count = (card: Card, presence: GraphNode['presence']): number =>
  storedOf(card).filter((node) => node.presence === presence).length;

const NODE_STATE: Record<CardState, string> = {
  ok: 'Present',
  missing: 'Missing',
  replaced: 'Other file in its place',
  failed: 'Check failed',
  invalid: 'Record problem',
  unchecked: 'Not checked',
  unsupported: 'Cannot be checked',
  absent: 'Not in this release',
  none: '',
};

/** One object's state in words. */
export const stateText = (state: CardState): string => NODE_STATE[state];

const REST: readonly [GraphNode['presence'], string][] = [
  ['missing', 'missing'],
  ['failed', 'could not be checked'],
  ['unchecked', 'not checked'],
  ['unsupported', 'cannot be checked'],
];

const GROUP_WORDS: Partial<Record<CardKind, string>> = { 'image-copy': 'copies', item: 'originals' };

/** How many of a group are in each state: "3 of 6 copies · 1 missing · 2 not checked". Nobody speaks for the others. */
function groupState(card: Card): string {
  const total = storedOf(card).length;
  const what = GROUP_WORDS[card.kind] ?? 'files';
  const rest = REST.map(([presence, text]) => [count(card, presence), text] as const).filter(([n]) => n > 0);
  const [first] = rest;
  if (first === undefined) return `${total} of ${total} ${what}`;
  if (first[0] === total) return `${total} ${what} · ${first[1]}`;
  if (rest.length === 1 && first[1] === 'missing') return `${first[0]} of ${total} ${what} missing`;
  return [`${count(card, 'present')} of ${total} ${what}`, ...rest.map(([n, text]) => `${n} ${text}`)].join(' · ');
}

/** How many pages of the graph use the members now; for what only the version before used, how many did. */
function usersText({ change, pages, pagesBefore }: Card): string {
  if (change === 'removed') return `Was used by ${plural(pagesBefore.length, 'page')} here`;
  return `Used by ${plural(pages.length, 'page')} here`;
}

/** What stands above a card's title: what it is, its stored name, or for several files how many pages use them. */
export function cardOverline(card: Card): string {
  const first = card.members[0]!;
  if (first.item && versionsOf(card).length === 1) return itemOverline(first.item);
  if (card.members.length > 1) return usersText(card);
  return !first.key || first.names?.length ? kindName(card.kind) : shortKey(first.key);
}

function ownState(card: Card): string {
  if (card.kind === 'item' && versionsOf(card).length === 1) {
    return card.state === 'none' || card.state === 'invalid'
      ? NODE_STATE[card.state]
      : `Original: ${NODE_STATE[card.state].toLowerCase()}`;
  }
  return card.members.length > 1 ? groupState(card) : NODE_STATE[card.state];
}

/** The state line of a card: "Present · 9.1 kB", "1 of 6 copies missing". A removed object was not looked at. */
export function cardState(card: Card): string {
  if (card.change === 'removed') return 'Used by the version before';
  if (card.kind === 'entry' && card.state === 'none') return 'Part of the release record';
  const state = ownState(card);
  const size = card.state === 'ok' ? sizeOf(card.members) : null;
  return [state, size].filter(Boolean).join(' · ');
}

const PROBLEM_TEXTS: Record<string, string> = {
  OBJECT_MISSING: 'The release names this file, but it is not in the storage.',
  OBJECT_SIZE_DIFFERS: 'The storage holds a file of another size in its place.',
  OBJECT_CHECK_FAILED: 'The storage did not answer the check. The file may still be there.',
  RECORD_MISSING: 'The release names this record, but it is not in the storage.',
  RECORD_TOO_LARGE: 'This record is larger than the inspector reads.',
  RECORD_INVALID: 'This record holds something it should not; that part was left out.',
  RECORD_INCONSISTENT: 'The records of this page contradict each other: one names something the other does not.',
  MERGE_CONFLICT: 'Two records say different things about it.',
  PAGE_NOT_IN_RELEASE: 'This release does not have the page.',
};

const UNREADABLE_PAGE =
  'What the release says about this page cannot be read, or two pages claim its ID, so what it uses is not known.';

/**
 * What is wrong with the members, each said once, and what it means in this graph. Of a card for many pictures nothing
 * is said here: each of them has texts of its own (picturesOf).
 */
export function problemTexts(card: Card, graph: StorageGraph): string[] {
  if (versionsOf(card).length > 1) return [];
  const codes = new Set(card.members.flatMap((node) => (node.problems ?? []).map((problem) => problem.code)));
  const textOf = (code: string) =>
    card.kind === 'page' && code === 'RECORD_INVALID'
      ? UNREADABLE_PAGE
      : (itemProblemText(card, code) ?? PROBLEM_TEXTS[code] ?? code);
  return [...[...codes].map(textOf), ...itemConsequences(card, graph)];
}

const REASON_ORDER: readonly RetentionKind[] = ['live', 'preview', 'migration-preview', 'operation', 'history'];

/** How many operations of a node are known by name; `more`: its list of reasons left some out. */
function operationsOf(node: GraphNode): { known: number; more: boolean } {
  const listed = (node.referencedBy?.reasons ?? []).filter((one) => one.reason === 'operation');
  const known = new Set(listed.map((one) => one.operation)).size;
  return { known, more: (node.referencedBy?.counts.operation ?? 0) > listed.length };
}

/** "2 earlier versions", or for members that differ "1 to 4 earlier versions". */
function range(counts: readonly number[], one: string): string {
  const [least, most] = [Math.min(...counts), Math.max(...counts)];
  return least === most ? plural(most, one) : `${least} to ${plural(most, one)}`;
}

function operationText(members: readonly GraphNode[]): string {
  const operations = members.map(operationsOf);
  const least = operations.some((one) => one.more) ? 'At least ' : '';
  return `${least}${range(
    operations.map((one) => one.known),
    'unfinished operation',
  )}`;
}

/** One kind of reason, for the members that have it. */
function reasonText(kind: RetentionKind, members: readonly GraphNode[]): string {
  if (kind === 'live') return 'The live version';
  if (kind === 'preview') return 'The current preview';
  if (kind === 'migration-preview') return 'The reviewed preview of a site migration';
  if (kind === 'operation') return operationText(members);
  const counts = members.map((node) => node.referencedBy?.counts.history ?? 0);
  return range(counts, 'earlier version');
}

/**
 * Why the members are kept, one line per kind of reason; a reason only some members have says how many. Empty: nothing
 * that was checked uses them.
 */
export function keptBy(card: Card): string[] {
  const stored = storedOf(card);
  const total = stored.length;
  return REASON_ORDER.flatMap((kind) => {
    const having = stored.filter((node) => (node.referencedBy?.counts[kind] ?? 0) > 0);
    if (having.length === 0) return [];
    const some = having.length === total ? '' : ` (${having.length} of these ${total})`;
    return [`${reasonText(kind, having)}${some}`];
  });
}

const STOP_TEXTS: Record<StopReason, string> = {
  checks: 'the limit of checks was reached',
  records: 'the limit of records was reached',
  'record-bytes': 'the records are too large to read more',
  'graph-size': 'the pages use more files than one graph shows',
  'output-size': 'the pages use more files than one graph shows',
  database: 'the list of operations could not be read whole',
  'phase-time': 'the storage answers slowly',
  time: 'the time ran out',
  'lanes-busy': 'the storage did not answer in time',
  'store-failed': 'the storage could not be read',
  'client-gone': 'the request was stopped',
};

const because = (stop: StopReason | null): string => (stop === null ? '' : `: ${STOP_TEXTS[stop]}`);

export interface Notice {
  tone: 'warning' | 'destructive';
  text: string;
}

const RELEASE_NOTICES: Partial<Record<GraphCoverage['release'], string>> = {
  'beyond-capacity':
    'This version is too far back to open here: the history is read from the live version, a few dozen versions deep.',
  broken: 'The history of this site is broken here: a record of it is missing or cannot be read.',
};

const UNSUPPORTED = 'This storage cannot say whether a file is there without reading it, so files are not checked.';

function presenceNotices({ presence }: GraphCoverage): string[] {
  if (presence.state === 'unsupported') return [UNSUPPORTED];
  const { checkable, completed, failed, records } = presence;
  const left = checkable - completed - failed;
  const notices: string[] = [];
  if (left > 0) notices.push(`${left} of ${plural(checkable, 'file')} not checked${because(presence.stoppedBy)}.`);
  if (failed > 0) {
    const text = `${failed} of ${plural(checkable, 'file')} could not be checked: the storage did not answer.`;
    notices.push(text);
  }
  const unread = records.failed + records.unchecked;
  if (unread > 0) notices.push(`${unread} of ${plural(records.total, 'private uses record')} could not be read.`);
  return notices;
}

function graphNotice({ nodes, coverage }: StorageGraph): string {
  const { stoppedBy } = coverage.graph;
  if (nodes.length === 0) return `The records could not be read${because(stoppedBy)}.`;
  if (stoppedBy !== null) return `The graph is not whole${because(stoppedBy)}.`;
  return 'The graph is not whole: a part of the release record cannot be read.';
}

function diffNotice(graph: StorageGraph): string | null {
  const { diff } = graph;
  if (diff === undefined || comparisonOf(graph) !== null) return null;
  if (diff.state === 'unavailable') {
    return diff.base === null
      ? 'This is the first version: there is none before it to compare with.'
      : 'The version before could not be read, so nothing is compared.';
  }
  return 'Not everything was read or fits, so the comparison is left out.';
}

/** What the reader must know before trusting the picture; empty when everything asked was read. */
export function noticesOf(graph: StorageGraph): Notice[] {
  const { coverage } = graph;
  const release = RELEASE_NOTICES[coverage.release];
  if (release !== undefined) return [{ tone: 'warning', text: release }];
  const texts = [
    coverage.graph.state === 'complete' ? null : graphNotice(graph),
    ...(graph.nodes.length === 0 ? [] : presenceNotices(coverage)),
    diffNotice(graph),
  ];
  return texts.filter((text) => text !== null).map((text) => ({ tone: 'warning', text }));
}

const PART_NAMES = { live: 'the live version', preview: 'the preview', operations: 'unfinished operations' } as const;
type Part = keyof typeof PART_NAMES;
const PARTS = Object.keys(PART_NAMES) as Part[];

const listOf = (parts: readonly string[]): string =>
  parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? 'nothing yet');

/** Why a part was not covered, said for that part: "Unfinished operations were not read whole: …". */
function uncovered({ retention }: GraphCoverage, part: Part): string {
  const [state, stop] = [retention[part], retention.stoppedBy[part]];
  const what = capital(PART_NAMES[part]);
  const verb = part === 'operations' ? 'were' : 'was';
  if (state === 'incomplete') {
    const why = stop === null ? ': a record of it cannot be read' : because(stop);
    return `${what} ${verb} not read whole${why}.`;
  }
  const why = part === 'operations' && stop === null ? ': this server has no list of them' : because(stop);
  return `${what} ${verb} not looked at${why}.`;
}

/** How far "Kept by" looked, and what it did not see: an empty answer is not "unused". */
export function keptByScope(coverage: GraphCoverage): string {
  const { retention } = coverage;
  const covered = PARTS.filter((part) => retention[part] === 'covered');
  const parts: string[] = covered.map((part) => PART_NAMES[part]);
  const earlier = retention.history.releasesScanned - Number(retention.live === 'covered');
  if (earlier > 0) parts.push(plural(earlier, 'earlier version'));
  const rest = PARTS.filter((part) => retention[part] !== 'covered').map((part) => uncovered(coverage, part));
  if (retention.history.state !== 'complete') {
    rest.push(`Not every earlier version was looked at${because(retention.history.stoppedBy)}.`);
  }
  return [`Looked at ${listOf(parts)}.`, ...rest].join(' ');
}
