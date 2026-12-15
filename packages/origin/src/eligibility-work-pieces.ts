// One handler's index reads at once: coalesced per key and kind, admitted through the handler's share of
// the process gate, and bounded in how long a request waits for room.
// - Requests for the same key and the same kind share one read and one parse. A request for a shard never
//   joins a read opened with the root's ceiling, and the reverse.
// - Every request gets the shared value and applies its own context rules to it (the place of a shard).
// - A request that finds no room within the wait is incomplete, never a negative: the caller answers
//   `503 no-store`, and does not start the walk as a way around the cap.
// - The reservation is released when the read settles: on success, on failure and after an abort, never
//   while the read may still hold memory. A read every request left is aborted through its signal.
import { type CancelTimer, SYSTEM_CLOCK, type WorkClock } from './eligibility-work-clock.js';
import type { Reservation, WorkShare } from './eligibility-work-gate.js';
import {
  INDEX_WAIT_MS,
  PIECE_CEILINGS,
  type PieceKind,
  checkedWaitMs,
  isPieceKind,
} from './eligibility-work-limits.js';

/** What the reader is given once its piece is admitted. */
export interface AdmittedRead {
  key: string;
  kind: PieceKind;
  /** The ceiling of the kind asked for. A piece over it is refused before its bytes are read. */
  ceiling: number;
  /** Aborted when every request for this piece has left. The reader must stop and settle. */
  signal: AbortSignal;
  /**
   * The size the store declared, before the bytes are materialized. Lowers the reservation to it.
   * False when the size passes the ceiling: the reader refuses the piece without reading it.
   * Called at most once.
   */
  declare(size: number): boolean;
}

/** Reads, checks and parses one piece. Its failures reach every request that waited for it. */
export type PieceReader<T> = (read: AdmittedRead) => Promise<T>;

export type IncompleteReason = 'busy' | 'aborted';

/** A request's outcome. There is no negative here: a missing or damaged piece is the reader's value. */
export type PieceOutcome<T> = { status: 'read'; value: T } | { status: 'incomplete'; reason: IncompleteReason };

export interface PieceRequest {
  /** The request's own cancellation. An aborted request is incomplete and stops counting as a waiter. */
  signal?: AbortSignal;
}

export interface PieceWork<T> {
  get(key: string, kind: PieceKind, request?: PieceRequest): Promise<PieceOutcome<T>>;
  /** Pieces queued or read for this handler: one per key and kind, however many requests wait. */
  inFlight(): number;
}

export interface PieceWorkOptions<T> {
  share: WorkShare;
  read: PieceReader<T>;
  clock?: WorkClock;
  waitMs?: number;
  ceilings?: Readonly<Record<PieceKind, number>>;
}

interface Waiter<T> {
  /** When its wait for room ends, by the injected clock. Checked again at admission. */
  deadline: number;
  settle(outcome: PieceOutcome<T>): void;
  fail(error: unknown): void;
  stopWaiting: CancelTimer;
  detach: () => void;
}

interface Joined<T> {
  outcome: Promise<PieceOutcome<T>>;
  waiter: Waiter<T>;
}

interface Flight<T> {
  slot: string;
  key: string;
  kind: PieceKind;
  waiters: Set<Waiter<T>>;
  controller: AbortController;
  withdraw: () => boolean;
  isRunning: boolean;
}

function checkedCeilings(ceilings: Readonly<Record<PieceKind, number>>): Readonly<Record<PieceKind, number>> {
  const isValid = (value: number) => Number.isSafeInteger(value) && value > 0;
  if (!isValid(ceilings.root) || !isValid(ceilings.shard)) {
    throw new RangeError('eligibility work: ceilings must be positive integers');
  }
  return Object.freeze({ root: ceilings.root, shard: ceilings.shard });
}

const slotOf = (key: string, kind: PieceKind) => `${kind}\u0000${key}`;
const incomplete = (reason: IncompleteReason) => ({ status: 'incomplete', reason }) as const;

function declaration(reservation: Reservation, ceiling: number): (size: number) => boolean {
  let isDeclared = false;
  return (size) => {
    if (isDeclared) throw new Error('eligibility work: a piece declares its size once');
    isDeclared = true;
    if (!Number.isSafeInteger(size) || size < 0 || size > ceiling) return false;
    reservation.shrink(size);
    return true;
  };
}

function settleAll<T>(flight: Flight<T>, settle: (waiter: Waiter<T>) => void): void {
  for (const waiter of flight.waiters) {
    waiter.detach();
    settle(waiter);
  }
  flight.waiters.clear();
}

class Pieces<T> implements PieceWork<T> {
  private readonly share: WorkShare;
  private readonly read: PieceReader<T>;
  private readonly clock: WorkClock;
  private readonly waitMs: number;
  private readonly ceilings: Readonly<Record<PieceKind, number>>;
  private readonly flights = new Map<string, Flight<T>>();

  constructor(options: PieceWorkOptions<T>) {
    this.share = options.share;
    this.read = options.read;
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.waitMs = checkedWaitMs(options.waitMs ?? INDEX_WAIT_MS);
    this.ceilings = checkedCeilings(options.ceilings ?? PIECE_CEILINGS);
  }

  get(key: string, kind: PieceKind, request: PieceRequest = {}): Promise<PieceOutcome<T>> {
    if (!isPieceKind(kind)) throw new TypeError(`eligibility work: unknown piece kind ${String(kind)}`);
    if (request.signal?.aborted) return Promise.resolve(incomplete('aborted'));
    const existing = this.flights.get(slotOf(key, kind));
    const flight = existing ?? this.open(key, kind);
    const { outcome, waiter } = this.join(flight, request.signal);
    if (!existing) this.requestRoom(flight);
    // A zero wait admits only what has room now: a request that would queue is incomplete at once.
    if (this.waitMs === 0 && !flight.isRunning) this.leave(flight, waiter, 'busy');
    return outcome;
  }

  inFlight(): number {
    return this.flights.size;
  }

  private open(key: string, kind: PieceKind): Flight<T> {
    const flight: Flight<T> = {
      slot: slotOf(key, kind),
      key,
      kind,
      waiters: new Set(),
      controller: new AbortController(),
      withdraw: () => false,
      isRunning: false,
    };
    this.flights.set(flight.slot, flight);
    return flight;
  }

  // Called once the first request has joined, so that an admission during this call finds it waiting.
  private requestRoom(flight: Flight<T>): void {
    const bytes = this.ceilings[flight.kind];
    const admission = this.share.request(bytes, (reservation) => this.admitted(flight, reservation));
    flight.withdraw = () => admission.withdraw();
  }

  private join(flight: Flight<T>, signal: AbortSignal | undefined): Joined<T> {
    const onAbort = () => this.leave(flight, waiter, 'aborted');
    let waiter!: Waiter<T>;
    const outcome = new Promise<PieceOutcome<T>>((resolve, reject) => {
      waiter = {
        deadline: this.clock.now() + this.waitMs,
        settle: resolve,
        fail: reject,
        stopWaiting: () => {},
        detach: () => {
          waiter.stopWaiting();
          signal?.removeEventListener('abort', onAbort);
        },
      };
    });
    flight.waiters.add(waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (!flight.isRunning && this.waitMs > 0) {
      waiter.stopWaiting = this.clock.setTimer(this.waitMs, () => this.leave(flight, waiter, 'busy'));
    }
    return { outcome, waiter };
  }

  // A request leaves: on its own abort, or when its wait for room ran out.
  private leave(flight: Flight<T>, waiter: Waiter<T>, reason: IncompleteReason): void {
    if (!flight.waiters.delete(waiter)) return;
    waiter.detach();
    waiter.settle(incomplete(reason));
    if (flight.waiters.size > 0) return;
    this.forget(flight);
    if (!flight.withdraw()) flight.controller.abort();
  }

  // Admitted: the wait for room is over. A timer can be delivered late (a long synchronous parse holds the
  // event loop), so every deadline is checked again here: a request past its deadline is incomplete even
  // though room came. When none is left, the room goes back at once. The read starts in a later job, so that
  // a reader's own synchronous work never runs inside the gate's call.
  private admitted(flight: Flight<T>, reservation: Reservation): void {
    this.expireOverdue(flight);
    if (flight.waiters.size === 0) {
      this.forget(flight);
      reservation.release();
      return;
    }
    flight.isRunning = true;
    for (const waiter of flight.waiters) waiter.stopWaiting();
    queueMicrotask(() => void this.run(flight, reservation));
  }

  // With a zero wait nothing ever waits: a request that would queue was refused when it came, so whatever is
  // admitted was admitted in its own call, whatever the clock read meanwhile.
  private expireOverdue(flight: Flight<T>): void {
    if (this.waitMs === 0) return;
    const now = this.clock.now();
    for (const waiter of flight.waiters) {
      if (now <= waiter.deadline) continue;
      flight.waiters.delete(waiter);
      waiter.detach();
      waiter.settle(incomplete('busy'));
    }
  }

  private async run(flight: Flight<T>, reservation: Reservation): Promise<void> {
    const { key, kind } = flight;
    const ceiling = this.ceilings[kind];
    const signal = flight.controller.signal;
    try {
      if (signal.aborted) return;
      const value = await this.read({ key, kind, ceiling, signal, declare: declaration(reservation, ceiling) });
      settleAll(flight, (waiter) => waiter.settle({ status: 'read', value }));
    } catch (error) {
      settleAll(flight, (waiter) => waiter.fail(error));
    } finally {
      reservation.release();
      this.forget(flight);
    }
  }

  private forget(flight: Flight<T>): void {
    if (this.flights.get(flight.slot) === flight) this.flights.delete(flight.slot);
  }
}

export function createPieceWork<T>(options: PieceWorkOptions<T>): PieceWork<T> {
  return new Pieces(options);
}
