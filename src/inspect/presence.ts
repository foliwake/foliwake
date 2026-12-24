// Whether the drawn objects are in the store. Public objects are checked with `head`, never read; the few private
// records a page names (uses records) are read as records. Checks run in the presence phase's queue: when its share of
// the time or the number of checks runs out, the rest stay `unchecked`, and nothing of them is guessed.
import type { InspectStorage } from './boundary.js';
import type { GraphNode } from './graph-model.js';
import type { Latch } from './lifetimes.js';
import { probeOf } from './keys.js';
import type { RecordRead } from './record-reads.js';
import { InspectStop } from './stop.js';

/** The counts of the presence section. They reconcile: see `presenceCounts`. */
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
}

const isCheckable = (node: GraphNode): boolean => node.target?.class === 'public-object';
const isUnreadRecord = (node: GraphNode): boolean => node.target?.class === 'record' && node.presence === 'unchecked';

/** What a check needs. `signal`: the build's; a call it aborted says nothing about its object. */
export interface PresenceContext {
  storage: InspectStorage;
  latch: Latch;
  signal: AbortSignal;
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
  });
}

const PRESENCE_OF_READ = {
  ok: ['present', null],
  missing: ['missing', 'RECORD_MISSING'],
  'too-large': ['present', 'RECORD_TOO_LARGE'],
  invalid: ['present', 'RECORD_INVALID'],
  failed: ['failed', 'OBJECT_CHECK_FAILED'],
} as const satisfies Record<RecordRead['status'], unknown>;

async function checkRecord(node: GraphNode, { storage, latch, signal }: PresenceContext): Promise<void> {
  const digest = `sha256:${node.target!.key.slice(-'.json'.length - 64, -'.json'.length)}`;
  const read = await storage.usesRecord('entities', digest);
  if (signal.aborted && read.status === 'failed') return;
  latch.write(() => {
    const [presence, problem] = PRESENCE_OF_READ[read.status];
    node.presence = presence;
    node.presenceBy = 'read';
    if (problem !== null) node.problems.add(problem);
    if (read.status === 'ok' || read.status === 'too-large') node.size = read.size;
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
  const records = drawn.filter(isUnreadRecord).map((node) => unlessStopped(checkRecord(node, context)));
  const objects = drawn.filter(isCheckable).map((node) => unlessStopped(checkObject(node, context)));
  return { all: Promise.all([...records, ...objects]) };
}

/** The section's counts. `started`: the checks the budget admitted. */
export function presenceCounts(nodes: Iterable<GraphNode>, started: number): PresenceCounts {
  const count = { present: 0, missing: 0, failed: 0, unsupported: 0, unchecked: 0, 'not-applicable': 0 };
  let checkable = 0;
  for (const node of nodes) {
    if (!isCheckable(node)) continue;
    checkable += 1;
    count[node.presence] += 1;
  }
  const completed = count.present + count.missing;
  const inFlightAtAnswer = started - completed - count.failed;
  const unchecked = count.unchecked - inFlightAtAnswer;
  const { present, missing, failed, unsupported } = count;
  return { checkable, started, completed, present, missing, failed, unsupported, inFlightAtAnswer, unchecked };
}
