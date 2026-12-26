// Whether the drawn objects are in the store. Stored objects, public or the private original of a catalog version, are
// checked with `head`, never read; the few private records a page names (uses records) are read as records. Checks run in the presence phase's queue: when its share of
// the time or the number of checks runs out, the rest stay `unchecked`, and nothing of them is guessed.
import { type Reference, bindsTheSame, referencesIn, usesRecordIs } from './bound-versions.js';
import type { InspectStorage } from './boundary.js';
import type { GraphNode } from './graph-model.js';
import type { Latch } from './lifetimes.js';
import { probeOf, usesRecordOf } from './keys.js';
import type { RecordRead } from './record-reads.js';
import { InspectStop } from './stop.js';

/** The private records a page names (its uses records). They are read, not checked with `head`. */
export interface RecordCounts {
  total: number;
  present: number;
  missing: number;
  failed: number;
  unchecked: number;
}

/** The counts of the presence section. They reconcile: see `presenceCounts`. `records` is counted apart. */
export interface PresenceCounts {
  checkable: number;
  started: number;
  completed: number;
  present: number;
  missing: number;
  failed: number;
  unsupported: number;
  inFlightAtAnswer: number;
  unchecked: number;
  records: RecordCounts;
}

const isCheckable = (node: GraphNode): boolean => node.target !== null && node.target.class !== 'record';
const isNamedRecord = (node: GraphNode): boolean => node.target?.class === 'record' && node.kind === 'object';
const isUnreadRecord = (node: GraphNode): boolean => isNamedRecord(node) && node.presence === 'unchecked';

/** What a check needs. `signal`: the build's; a call it aborted says nothing about its object. */
export interface PresenceContext {
  storage: InspectStorage;
  latch: Latch;
  signal: AbortSignal;
  /** Told of a record that is there and cannot be used. */
  onUnusable: () => void;
}

async function checkObject(node: GraphNode, { storage, latch, signal }: PresenceContext): Promise<void> {
  const answer = await storage.head(probeOf(node.target!));
  if (signal.aborted && answer.status === 'failed') return;
  latch.write(() => {
    node.presence = answer.status;
    if (answer.status !== 'unsupported') node.presenceBy = 'head';
    if (answer.status === 'missing') node.problems.add('OBJECT_MISSING');
    if (answer.status === 'failed') node.problems.add('OBJECT_CHECK_FAILED');
    if (answer.status !== 'present') return;
    node.size = answer.size;
    node.contentType = answer.contentType;
    if (node.expectedSize !== null && node.expectedSize !== answer.size) node.problems.add('OBJECT_SIZE_DIFFERS');
  });
}

/** The drawn catalog versions by node ID, and the page records: a uses record speaks for the pages that name it. */
interface Bound {
  items: ReadonlyMap<string, GraphNode>;
  entries: readonly GraphNode[];
}

/**
 * Gives each version the references its pages name it by. A page is believed only when its uses record binds exactly
 * the versions its own record does; otherwise the two contradict each other, which is a problem of that page.
 */
function noteReferences(references: readonly Reference[], digest: string, { items, entries }: Bound): boolean {
  const pages = entries.filter(({ entry }) => usesRecordIs(entry!, digest));
  const others = pages.filter(({ entry }) => !bindsTheSame(entry!, references));
  for (const node of others) node.problems.add('RECORD_INCONSISTENT');
  if (others.length < pages.length) for (const { as, to } of references) items.get(`item:${to}`)?.names.add(as);
  return others.length === 0;
}

const PRESENCE_OF_READ = {
  ok: ['present', null],
  missing: ['missing', 'RECORD_MISSING'],
  'too-large': ['present', 'RECORD_TOO_LARGE'],
  invalid: ['present', 'RECORD_INVALID'],
  failed: ['failed', 'OBJECT_CHECK_FAILED'],
} as const satisfies Record<RecordRead['status'], unknown>;

async function checkRecord(
  node: GraphNode,
  bound: Bound,
  { storage, latch, signal, onUnusable }: PresenceContext,
): Promise<void> {
  const { domain, digest } = usesRecordOf(node.target!)!;
  const read = await storage.usesRecord(domain, digest);
  if (signal.aborted && read.status === 'failed') return;
  const isPictures = domain === 'assets' && read.status === 'ok';
  const references = isPictures ? referencesIn(read, digest) : null;
  latch.write(() => {
    const [presence, problem] = PRESENCE_OF_READ[read.status];
    node.presence = presence;
    node.presenceBy = 'read';
    if (problem !== null) node.problems.add(problem);
    if (read.status === 'ok' || read.status === 'too-large') node.size = read.size;
    if (!isPictures) return;
    if (references === null) node.problems.add('RECORD_INVALID');
    if (references === null || !noteReferences(references, digest, bound)) onUnusable();
  });
}

/** A check that never started, or was cut, leaves its node unchecked. */
async function unlessStopped(check: Promise<void>): Promise<void> {
  try {
    await check;
  } catch (error) {
    if (!(error instanceof InspectStop)) throw error;
  }
}

/** The pages' own records and bodies first, then their media: a cut answer still covers every asked page. */
const byColumn = (a: GraphNode, b: GraphNode): number => a.column - b.column;

/** The checks of one build. `all` settles when each has answered or was refused; it fails only on a defect. */
export interface PresenceRun {
  all: Promise<unknown>;
}

/** Starts the checks of every drawn object. */
export function checkPresence(nodes: Iterable<GraphNode>, context: PresenceContext): PresenceRun {
  const drawn = [...nodes].sort(byColumn);
  const items = new Map(drawn.filter((node) => node.item !== null).map((node) => [node.id, node]));
  const bound = { items, entries: drawn.filter((node) => node.kind === 'entry' && node.entry !== null) };
  const records = drawn.filter(isUnreadRecord).map((node) => unlessStopped(checkRecord(node, bound, context)));
  const objects = drawn.filter(isCheckable).map((node) => unlessStopped(checkObject(node, context)));
  return { all: Promise.all([...records, ...objects]) };
}

type ByPresence = Record<GraphNode['presence'], number>;

function countOf(nodes: readonly GraphNode[]): ByPresence {
  const count = { present: 0, missing: 0, failed: 0, unsupported: 0, unchecked: 0, 'not-applicable': 0 };
  for (const node of nodes) count[node.presence] += 1;
  return count;
}

function recordCounts(nodes: readonly GraphNode[]): RecordCounts {
  const { present, missing, failed, unchecked } = countOf(nodes);
  return { total: nodes.length, present, missing, failed, unchecked };
}

/** The section's counts. `started`: the checks the budget admitted. */
export function presenceCounts(drawn: Iterable<GraphNode>, started: number): PresenceCounts {
  const nodes = [...drawn];
  const objects = nodes.filter(isCheckable);
  const { present, missing, failed, unsupported, unchecked: open } = countOf(objects);
  const completed = present + missing;
  const inFlightAtAnswer = started - completed - failed;
  const unchecked = open - inFlightAtAnswer;
  const records = recordCounts(nodes.filter(isNamedRecord));
  const checks = { started, completed, present, missing, failed, unsupported, inFlightAtAnswer, unchecked };
  return { checkable: objects.length, ...checks, records };
}
