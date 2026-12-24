// The status of a request (docs/contracts/media-catalog.md §3.6): read-only, never a bootstrap, and not bound by the
// 24-hour window. It observes two things: the committed prefix at a root it reads, and only when that prefix has no
// first record of the id and sequences are left, the successor key of that root. Neither is a promise about later.
import type { Digest } from '../../shared/canonical.js';
import { adoptionProblem } from './candidate.js';
import { evidence, storeUnsupported, unknownRead } from './halt.js';
import { getWithin } from './io.js';
import { MAX_SEQ, entryKey } from './keys.js';
import type { ReadContext } from './reader.js';
import type { Replay } from './replay.js';
import { classify, entryCheck } from './stored.js';
import type { RootRecord, VoidReason } from './types.js';

/** The root a status was observed at: its epoch, tip and generation. */
export interface RootSummary {
  epoch: string;
  tip: { seq: number; entry: Digest };
  generation: number;
}

export type RequestStatus =
  | { status: 'applied'; seq: number; root: RootSummary }
  | { status: 'void'; seq: number; reason: VoidReason; root: RootSummary }
  | { status: 'reused'; seq: number; root: RootSummary }
  | { status: 'pending'; seq: number; root: RootSummary }
  | { status: 'unknown'; root: RootSummary }
  | { status: 'uninitialized'; bootstrap: 'none' | 'incomplete' };

export const summaryOf = (root: RootRecord): RootSummary => ({
  epoch: root.epoch,
  tip: { ...root.tip },
  generation: root.generation,
});

/** What a status asks about: a request id, and its payload; null for whatever payload the id was sent with. */
export interface AskedRequest {
  id: string;
  payload: Digest | null;
}

const isPayload = (asked: AskedRequest, payload: Digest): boolean =>
  asked.payload === null || asked.payload === payload;

/** The committed answer at `replay`, from the first record of the id; null when the prefix holds none. */
function committedStatus(replay: Replay, root: RootRecord, asked: AskedRequest): RequestStatus | null {
  const record = replay.request(asked.id);
  if (!record) return null;
  const at = { seq: record.seq, root: summaryOf(root) };
  if (!isPayload(asked, record.payload)) return { status: 'reused', ...at };
  if (record.result === 'applied') return { status: 'applied', ...at };
  return { status: 'void', reason: record.reason!, ...at };
}

/** What the successor key of `root` holds, judged on the state at `root`. */
async function successorStatus(
  context: ReadContext,
  replay: Replay,
  root: RootRecord,
  request: AskedRequest,
  deadline: number,
): Promise<RequestStatus> {
  const seq = root.tip.seq + 1;
  const key = entryKey(root.epoch, seq);
  const outcome = await getWithin(context.store, context.clock, deadline, key);
  const found = classify(outcome, key, entryCheck(context.scope, root.epoch, seq));
  if (found.kind === 'unknown') throw unknownRead(found.reason);
  if (found.kind === 'unsupported') throw storeUnsupported(found.reason);
  if (found.kind === 'damaged') throw evidence(found.reason);
  if (found.kind === 'missing') return { status: 'unknown', root: summaryOf(root) };
  const problem = adoptionProblem(replay, root, found.value);
  if (problem !== null) throw evidence(`${key} holds a candidate that cannot be adopted: ${problem}`);
  const { id, payload } = found.value.request;
  if (id === request.id && isPayload(request, payload)) return { status: 'pending', seq, root: summaryOf(root) };
  return { status: 'unknown', root: summaryOf(root) };
}

/** The status of `request` at `root`, whose state `replay` is (contract §3.6). */
export async function statusAt(
  context: ReadContext,
  replay: Replay,
  root: RootRecord,
  request: AskedRequest,
  deadline: number,
): Promise<RequestStatus> {
  const committed = committedStatus(replay, root, request);
  if (committed !== null) return committed;
  if (root.tip.seq >= MAX_SEQ) return { status: 'unknown', root: summaryOf(root) };
  return successorStatus(context, replay, root, request, deadline);
}
