// The words of the storage graph screen: what a card is and how it is, why an object is kept, and what was not
// checked. Presence, "kept by" and "not checked" mean exactly what core's document means by them: an object that was
// not checked is never called missing, and nothing is ever called unused. Pure: test/admin-ui/graph-text.test.js.
import type {
  GraphCoverage,
  GraphNode,
  RetentionReason,
  StopReason,
  StorageGraph,
} from '../../api/storage-graph-types';
import type { Card, CardKind, CardState } from './drawn-graph';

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
  uses: ['Private uses record', 'private uses records'],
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
  uses: 'Which collection entries the page was made from. Private: never served.',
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
  card.members.filter((node) => node.presence === presence).length;

const NODE_STATE: Record<CardState, string> = {
  ok: 'Present',
  missing: 'Missing',
  failed: 'Check failed',
  invalid: 'Record problem',
  unchecked: 'Not checked',
  unsupported: 'Cannot be checked',
  absent: 'Not in this release',
  none: '',
};

/** One object's state in words. */
export const stateText = (state: CardState): string => NODE_STATE[state];

function groupState(card: Card): string {
  const total = card.members.length;
  const what = card.kind === 'image-copy' ? 'copies' : 'files';
  const missing = count(card, 'missing');
  if (missing > 0) return `${missing} of ${total} ${what} missing`;
  const present = count(card, 'present');
  if (present === total) return `${total} of ${total} ${what}`;
  if (present === 0) return `${total} ${what} · ${NODE_STATE[card.state].toLowerCase()}`;
  return `${present} of ${total} ${what} · others ${NODE_STATE[card.state].toLowerCase()}`;
}

/** What stands above a card's title: what it is, its stored name, or for several files how many pages use them. */
export function cardOverline(card: Card): string {
  const first = card.members[0]!;
  if (card.members.length > 1) return `Used by ${plural(card.pages.length, 'page')} here`;
  return !first.key || first.names?.length ? kindName(card.kind) : shortKey(first.key);
}

/** The state line of a card: "Present · 9.1 kB", "1 of 6 copies missing". A removed object was not looked at. */
export function cardState(card: Card): string {
  if (card.change === 'removed') return 'Used by the version before';
  if (card.kind === 'entry' && card.state === 'none') return 'Part of the release record';
  const state = card.members.length > 1 ? groupState(card) : NODE_STATE[card.state];
  const size = card.state === 'ok' ? sizeOf(card.members) : null;
  return [state, size].filter(Boolean).join(' · ');
}

const PROBLEM_TEXTS: Record<string, string> = {
  OBJECT_MISSING: 'The release names this file, but it is not in the storage.',
  OBJECT_CHECK_FAILED: 'The storage did not answer the check. The file may still be there.',
  RECORD_MISSING: 'The release names this record, but it is not in the storage.',
  RECORD_TOO_LARGE: 'This record is larger than the inspector reads.',
  RECORD_INVALID: 'This record holds something it should not; that part was left out.',
  RECORD_INCONSISTENT: 'The record describes a file that its list of files does not have.',
  MERGE_CONFLICT: 'Two records say different things about it.',
  PAGE_NOT_IN_RELEASE: 'This release does not have the page.',
};

/** What is wrong with the members, each said once. */
export function problemTexts(card: Card): string[] {
  const codes = new Set(card.members.flatMap((node) => (node.problems ?? []).map((problem) => problem.code)));
  return [...codes].map((code) => PROBLEM_TEXTS[code] ?? code);
}

const REASON_TEXTS: Partial<Record<RetentionReason['reason'], string>> = {
  live: 'The live version',
  preview: 'The current preview',
  'migration-preview': 'The reviewed preview of a site migration',
};

/** Why the members are kept, one line per kind of reason. Empty: nothing that was checked uses them. */
export function keptBy(card: Card): string[] {
  const references = card.members.flatMap((node) => (node.referencedBy ? [node.referencedBy] : []));
  const reasons = references.flatMap((one) => one.reasons);
  const lines = (['live', 'preview', 'migration-preview'] as const)
    .filter((name) => reasons.some((one) => one.reason === name))
    .map((name) => REASON_TEXTS[name]!);
  const operations = new Set(reasons.filter((one) => one.reason === 'operation').map((one) => one.operation));
  if (operations.size > 0) lines.push(plural(operations.size, 'unfinished operation'));
  const releases = new Set(reasons.filter((one) => one.reason === 'history').map((one) => one.siteRelease));
  const capped = references.some((one) => one.reasonCount > one.reasons.length);
  if (releases.size > 0) lines.push(`${capped ? 'More than ' : ''}${plural(releases.size, 'earlier version')}`);
  return lines;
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
    'This version is too far back to open here. The command `foliwake inspect page` on the server reaches further.',
  broken: 'The history of this site is broken here: a record of it is missing or cannot be read.',
};

function presenceNotice({ presence }: GraphCoverage): Notice | null {
  if (presence.state === 'complete' || presence.checkable === 0) return null;
  if (presence.state === 'unsupported') {
    return {
      tone: 'warning',
      text: 'This storage cannot say whether a file is there without reading it, so files are not checked.',
    };
  }
  const left = presence.checkable - presence.completed - presence.failed;
  const text = `${left} of ${plural(presence.checkable, 'file')} not checked${because(presence.stoppedBy)}.`;
  return { tone: 'warning', text };
}

/** What the reader must know before trusting the picture; empty when everything asked was read. */
export function noticesOf(graph: StorageGraph): Notice[] {
  const { coverage } = graph;
  const release = RELEASE_NOTICES[coverage.release];
  if (release !== undefined) return [{ tone: 'warning', text: release }];
  const notices: Notice[] = [];
  if (coverage.graph.state !== 'complete') {
    const what = graph.nodes.length === 0 ? 'The records could not be read' : 'The graph is not whole';
    notices.push({ tone: 'warning', text: `${what}${because(coverage.graph.stoppedBy)}.` });
  }
  const presence = graph.nodes.length === 0 ? null : presenceNotice(coverage);
  if (presence !== null) notices.push(presence);
  if (graph.diff?.state === 'unavailable') {
    const text =
      graph.diff.base === null
        ? 'This is the first version: there is none before it to compare with.'
        : 'The version before could not be read, so nothing is compared.';
    notices.push({ tone: 'warning', text });
  }
  if (graph.diff?.state === 'incomplete') {
    notices.push({ tone: 'warning', text: 'Not everything was read, so the comparison is left out.' });
  }
  return notices;
}

/** How far "Kept by" looked: said where it is read, so an empty answer is not taken for "unused". */
export function keptByScope({ retention }: GraphCoverage): string {
  const parts = [
    retention.live === 'covered' ? 'the live version' : null,
    retention.preview === 'covered' ? 'the preview' : null,
    retention.operations === 'covered' ? 'unfinished operations' : null,
  ].filter((part): part is string => part !== null);
  const earlier = retention.history.releasesScanned - 1;
  if (earlier > 0) parts.push(plural(earlier, 'earlier version'));
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? 'nothing yet');
  const rest = retention.history.state === 'complete' ? '' : ' Older versions were not looked at.';
  return `Looked at ${list}.${rest}`;
}
