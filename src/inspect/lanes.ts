// The one scheduler of an inspection's store calls. A lane belongs to one logical call (a typed record read, a
// `head`); the call takes it before its first store primitive, and every primitive inside it runs under that lane,
// so there is no second lane, no recursion and no deadlock. The lane is released only when the call and everything
// it opened have settled (LaneScope.track: the opening of a stream, its body, a cancellation). So `concurrency`
// lanes mean at most that many logical calls with store work still alive.
//
// One dispatch gate (PhaseQueue.gate) decides before every store call and every local read: the build stop and the
// queue's own stop, then the build deadline and the phase deadline by the clock's current time (a timer that has
// not run yet cannot let a call through), then the caller's budget. Timers only wake a build that waits.
//
// Each phase has its own queue. A phase stop (its time share, a refused budget) ends that queue only: nothing more of
// it is dispatched, and its calls in flight keep their lanes until they settle. The build stop (the deadline, the
// client gone) ends every queue and aborts the build signal. A call that is still waiting for a lane when the build
// stops never had one: its queue reports `lanes-busy` if none of its calls ever got one.
import type { InspectClock } from './clock.js';
import { InspectStop, type StopReason } from './stop.js';

/** What a call gets with its lane. */
export interface LaneScope {
  /** Aborted when the build stops; passed to every store call. */
  readonly signal: AbortSignal;
  /** Holds the lane until `work` settles (it never rejects the call). */
  track(work: Promise<unknown>): void;
}

/** Decides, once a lane is free, whether the call may still start: null, or why not. */
export type Admission = () => StopReason | null;

interface Waiter {
  queue: PhaseQueue;
  grant(): void;
  refuse(reason: StopReason): void;
}

/** One held lane: released when nothing it tracks is pending. */
class Holder {
  #pending = 0;
  #released = false;

  constructor(private readonly lanes: Lanes) {}

  track(work: Promise<unknown>): void {
    if (this.#released) return this.lanes.stray(work);
    this.#pending += 1;
    const settle = () => this.#settle();
    work.then(settle, settle);
  }

  #settle(): void {
    this.#pending -= 1;
    if (this.#pending > 0 || this.#released) return;
    this.#released = true;
    this.lanes.release();
  }
}

export interface LanesOptions {
  concurrency: number;
  clock: InspectClock;
  /** The build deadline on `clock`. */
  deadline: number;
  /** The client's signal: its abort is the build stop `client-gone`. */
  signal?: AbortSignal;
}

/** The lanes of one build. */
export class Lanes {
  readonly #concurrency: number;
  readonly #clock: InspectClock;
  readonly #controller = new AbortController();
  readonly #waiters: Waiter[] = [];
  readonly #queues = new Set<PhaseQueue>();
  readonly #drained: Array<() => void> = [];
  readonly #cancelDeadline: () => void;
  /** The build deadline on the clock. */
  readonly deadline: number;
  #held = 0;
  #strays = 0;
  #stoppedBy: StopReason | null = null;
  #closed = false;
  #stopped: Promise<StopReason>;
  #onStop!: (reason: StopReason) => void;

  constructor({ concurrency, clock, deadline, signal }: LanesOptions) {
    this.#concurrency = concurrency;
    this.#clock = clock;
    this.deadline = deadline;
    this.#stopped = new Promise((resolve) => (this.#onStop = resolve));
    this.#cancelDeadline = clock.after(deadline - clock.now(), () => this.stop('time'));
    if (signal?.aborted) this.stop('client-gone');
    signal?.addEventListener('abort', () => this.stop('client-gone'), { once: true });
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Lanes held now. */
  get outstanding(): number {
    return this.#held;
  }

  get stoppedBy(): StopReason | null {
    return this.#stoppedBy;
  }

  /** Whether the build is over (close). */
  get closed(): boolean {
    return this.#closed;
  }

  /** Resolves with the reason when the build stops. */
  stopped(): Promise<StopReason> {
    return this.#stopped;
  }

  /** The build stop, also when the deadline has passed and its timer has not run yet. */
  checkDeadline(): StopReason | null {
    if (this.#stoppedBy === null && this.#clock.now() >= this.deadline) this.stop('time');
    return this.#stoppedBy;
  }

  /** @internal */
  get clock(): InspectClock {
    return this.#clock;
  }

  /** A queue for one phase; `deadline` (on the clock) stops it with `phase-time`. */
  queue(name: string, { deadline }: { deadline?: number } = {}): PhaseQueue {
    const queue = new PhaseQueue(this, name);
    this.#queues.add(queue);
    if (this.#stoppedBy !== null) queue.stop(this.#stoppedBy);
    else if (this.#closed) queue.close();
    else if (deadline !== undefined) queue.stopAt(this.#clock, deadline);
    return queue;
  }

  /** The build stop: every queue ends, waiting calls are refused, and the build signal aborts. */
  stop(reason: StopReason): void {
    if (this.#stoppedBy !== null) return;
    this.#stoppedBy = reason;
    this.#cancelDeadline();
    for (const queue of this.#queues) queue.stop(this.#busyOr(queue, reason));
    this.#controller.abort(new InspectStop(reason));
    this.#onStop(reason);
  }

  /** A queue whose calls wait and none of which ever got a lane is stopped by busy lanes, not by the deadline. */
  #busyOr(queue: PhaseQueue, reason: StopReason): StopReason {
    const waits = this.#waiters.some((waiter) => waiter.queue === queue);
    return reason === 'time' && waits && !queue.dispatched ? 'lanes-busy' : reason;
  }

  /** The build is over: no queue dispatches again. drained() then waits only for the lanes still held. */
  close(): void {
    this.#closed = true;
    this.#cancelDeadline();
    for (const queue of this.#queues) queue.close();
    this.#checkDrained();
  }

  /** Resolves once the build is closed and no lane is held. */
  drained(): Promise<void> {
    return new Promise((resolve) => {
      this.#drained.push(resolve);
      this.#checkDrained();
    });
  }

  /** @internal A lane for `queue`: at once when one is free and nobody waits, else in turn. */
  acquire(queue: PhaseQueue): Promise<void> {
    if (this.#held < this.#concurrency && this.#waiters.length === 0) {
      this.#held += 1;
      return Promise.resolve();
    }
    return new Promise((grant, refuse) => {
      this.#waiters.push({ queue, grant, refuse: (reason) => refuse(new InspectStop(reason)) });
    });
  }

  /** @internal Refuses every call of `queue` that is still waiting. */
  refuseWaiting(queue: PhaseQueue, reason: StopReason): void {
    for (const waiter of this.#waiters.filter((w) => w.queue === queue)) {
      this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
      waiter.refuse(reason);
    }
  }

  /** @internal A lane is free: the next waiter takes it. */
  release(): void {
    const next = this.#waiters.shift();
    if (next) return next.grant();
    this.#held -= 1;
    this.#checkDrained();
  }

  /** @internal A holder for a lane just taken. */
  holder(): Holder {
    return new Holder(this);
  }

  /** @internal Work tracked after its lane was released: it is still waited for by drained(). */
  stray(work: Promise<unknown>): void {
    this.#strays += 1;
    const settle = () => {
      this.#strays -= 1;
      this.#checkDrained();
    };
    work.then(settle, settle);
  }

  #checkDrained(): void {
    if (!this.#closed || this.#held > 0 || this.#strays > 0) return;
    for (const resolve of this.#drained.splice(0)) resolve();
  }
}

/** The queue of one phase. */
export class PhaseQueue {
  #stoppedBy: StopReason | null = null;
  #closed = false;
  #dispatched = false;
  #cancelTimer: () => void = () => {};
  #deadline = Infinity;
  readonly #stopped: Promise<StopReason>;
  #onStop!: (reason: StopReason) => void;

  constructor(
    private readonly lanes: Lanes,
    readonly name: string,
  ) {
    this.#stopped = new Promise((resolve) => (this.#onStop = resolve));
  }

  get stoppedBy(): StopReason | null {
    return this.#stoppedBy;
  }

  /** Resolves with the reason when this queue stops: the phase moves on, its calls in flight keep their lanes. */
  whenStopped(): Promise<StopReason> {
    return this.#stopped;
  }

  /** Whether any call of this queue ever got a lane. */
  get dispatched(): boolean {
    return this.#dispatched;
  }

  /** @internal */
  stopAt(clock: InspectClock, deadline: number): void {
    this.#deadline = deadline;
    this.#cancelTimer = clock.after(deadline - clock.now(), () => this.stop('phase-time'));
  }

  /** Ends this queue: nothing more of it is dispatched; its calls in flight keep their lanes. */
  stop(reason: StopReason): void {
    if (this.#stoppedBy !== null) return;
    this.#stoppedBy = reason;
    this.#cancelTimer();
    this.lanes.refuseWaiting(this, reason);
    this.#onStop(reason);
  }

  /** @internal The build is over: later calls are refused, and this queue reports no stop of its own. */
  close(): void {
    this.#closed = true;
    this.#cancelTimer();
    this.lanes.refuseWaiting(this, 'time');
  }

  /** Why a call of this queue may not start now, without `admit`: a stop, or a deadline passed by the clock. */
  #blocked(): StopReason | null {
    if (this.#closed) return 'time';
    const build = this.lanes.checkDeadline();
    if (build !== null) return this.#stoppedBy ?? build;
    if (this.#stoppedBy === null && this.lanes.clock.now() >= this.#deadline) this.stop('phase-time');
    return this.#stoppedBy;
  }

  /**
   * The dispatch gate: the stops and deadlines, then `admit` (the caller's budget). Null: the work may start. A
   * refusal by `admit` stops this queue. Every store call (run) and every local read of a build passes it.
   */
  gate(admit: Admission): StopReason | null {
    const blocked = this.#blocked();
    if (blocked !== null) return blocked;
    const refused = admit();
    if (refused !== null && !this.#closed) this.stop(refused);
    return refused;
  }

  /**
   * Runs one logical call under a lane. The gate is passed before waiting for the lane and again once the lane is
   * free; a refusal throws InspectStop, and nothing behind it in this queue is dispatched. The answer is the call's
   * own; the lane stays held until everything the call tracked settled.
   */
  async run<T>(admit: Admission, call: (scope: LaneScope) => Promise<T>): Promise<T> {
    const early = this.#blocked();
    if (early !== null) throw new InspectStop(early);
    await this.lanes.acquire(this);
    const holder = this.lanes.holder();
    const refusal = this.gate(admit);
    if (refusal !== null) return this.#refuse(holder, refusal);
    this.#dispatched = true;
    const scope: LaneScope = { signal: this.lanes.signal, track: (work) => holder.track(work) };
    const work = started(call, scope);
    holder.track(work);
    return work;
  }

  #refuse(holder: Holder, reason: StopReason): never {
    holder.track(Promise.resolve());
    throw new InspectStop(reason);
  }
}

/** `work`, or the stop of its phase: a call in flight is not waited for, and its late answer changes nothing. */
export async function withinPhase<T>(queue: PhaseQueue, work: Promise<T>): Promise<T> {
  const stopped = queue.whenStopped().then((reason) => {
    throw new InspectStop(reason);
  });
  return Promise.race([work, stopped]);
}

/** The call's promise; a call that throws before it returns one is a rejected promise. */
function started<T>(call: (scope: LaneScope) => Promise<T>, scope: LaneScope): Promise<T> {
  try {
    return call(scope);
  } catch (error) {
    return Promise.reject(error);
  }
}
