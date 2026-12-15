// How much eligibility-index work one process may do at once: pieces and declared bytes read or parsed
// together, and how long a request may wait for room. What is kept afterwards is bounded elsewhere
// (the evidence budget); this bounds only the work in flight.
import { ELIGIBILITY_LIMITS } from '@foliwake/release-formats/eligibility';

/** The kind of index piece a reader asks for. It fixes the ceiling of the read. */
export type PieceKind = 'root' | 'shard';

/** A cap on work in flight: pieces at once and the sum of their reserved bytes. */
export interface WorkLimits {
  piecesAtOnce: number;
  bytesAtOnce: number;
}

const MEBIBYTE = 1024 * 1024;

/** Pieces read or parsed at once per process (per Worker isolate). Proposed; fixed by the peak benchmark. */
export const INDEX_READS_AT_ONCE = 4;
/** Declared bytes of the pieces read or parsed at once per process. Proposed; fixed by the peak benchmark. */
export const INDEX_BYTES_AT_ONCE = 4 * MEBIBYTE;
/** How long a request waits for room before its outcome is incomplete. Proposed. */
export const INDEX_WAIT_MS = 2_000;

/** The process-wide cap, the same on a Worker isolate and on a Docker origin. */
export const PROCESS_WORK_LIMITS: Readonly<WorkLimits> = Object.freeze({
  piecesAtOnce: INDEX_READS_AT_ONCE,
  bytesAtOnce: INDEX_BYTES_AT_ONCE,
});

/** The ceiling of each kind: a read opened for one kind is never shared with a reader of the other. */
export const PIECE_CEILINGS: Readonly<Record<PieceKind, number>> = Object.freeze({
  root: ELIGIBILITY_LIMITS.rootMaxBytes,
  shard: ELIGIBILITY_LIMITS.shardMaxBytes,
});

export const isPieceKind = (value: unknown): value is PieceKind => value === 'root' || value === 'shard';

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** `limits`, refused unless both figures are positive integers. */
export function checkedLimits(limits: WorkLimits): Readonly<WorkLimits> {
  if (!isPositiveInteger(limits.piecesAtOnce)) {
    throw new RangeError('eligibility work: piecesAtOnce must be a positive integer');
  }
  if (!isPositiveInteger(limits.bytesAtOnce)) {
    throw new RangeError('eligibility work: bytesAtOnce must be a positive integer');
  }
  return Object.freeze({ piecesAtOnce: limits.piecesAtOnce, bytesAtOnce: limits.bytesAtOnce });
}

/** A wait in milliseconds: a non-negative integer. */
export function checkedWaitMs(waitMs: number): number {
  if (!Number.isSafeInteger(waitMs) || waitMs < 0) {
    throw new RangeError('eligibility work: waitMs must be a non-negative integer');
  }
  return waitMs;
}
