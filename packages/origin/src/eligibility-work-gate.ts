// Admission of index work: one gate per process (a Worker isolate, or a Docker origin with many sites),
// and one share of it per handler. A piece is admitted when both its handler's share and the process have
// room. Requests wait in one queue, in order of arrival:
// - a request its handler's share cannot take yet is passed over, with every later request of that handler,
//   so that one busy site never holds up another;
// - a request the process cannot take yet stops the queue, so that a large piece is never starved by small
//   ones that keep arriving behind it.
// A single piece is always admitted when nothing else is in flight, at the share and at the process.
import { type WorkLimits, PROCESS_WORK_LIMITS, checkedLimits } from './eligibility-work-limits.js';

/** Work in flight, and requests still waiting for room. */
export interface WorkUsage {
  pieces: number;
  bytes: number;
  queued: number;
}

/** Room held by one admitted piece. Released once, on every exit; shrunk when its real size is known. */
export interface Reservation {
  readonly bytes: number;
  /** Lowers the reserved bytes to `bytes`. A larger figure is refused: a reservation never grows. */
  shrink(bytes: number): void;
  /** Gives the room back. Idempotent. */
  release(): void;
}

/** A request waiting in the queue. */
export interface Admission {
  /** Leaves the queue. False when the request was admitted already: release its reservation instead. */
  withdraw(): boolean;
}

/** One handler's part of the gate. */
export interface WorkShare {
  readonly limits: Readonly<WorkLimits>;
  /**
   * Asks for `bytes` of room. `admitted` is called once when room is found: during this call when there is
   * room now, or later from the release or declaration that made room. A request made from inside an
   * `admitted` call is considered in the pass that follows it, before the outer call returns.
   */
  request(bytes: number, admitted: (reservation: Reservation) => void): Admission;
  usage(): WorkUsage;
}

export interface WorkGate {
  readonly limits: Readonly<WorkLimits>;
  /** A share for one handler. Its limits default to the process limits and cannot pass them. */
  share(limits?: WorkLimits): WorkShare;
  usage(): WorkUsage;
}

interface Account {
  limits: Readonly<WorkLimits>;
  pieces: number;
  bytes: number;
  queued: number;
}

interface Waiting {
  account: Account;
  bytes: number;
  admitted: (reservation: Reservation) => void;
}

function hasRoom(account: Account, bytes: number): boolean {
  if (account.pieces === 0) return true;
  const hasPiece = account.pieces < account.limits.piecesAtOnce;
  return hasPiece && account.bytes + bytes <= account.limits.bytesAtOnce;
}

function charge(accounts: Account[], pieces: number, bytes: number): void {
  for (const account of accounts) {
    account.pieces += pieces;
    account.bytes += bytes;
  }
}

function usageOf(account: Account): WorkUsage {
  return { pieces: account.pieces, bytes: account.bytes, queued: account.queued };
}

function checkedBytes(bytes: number): number {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new RangeError('eligibility work: bytes must be a non-negative integer');
  }
  return bytes;
}

function shareLimits(process: Readonly<WorkLimits>, limits: WorkLimits | undefined): Readonly<WorkLimits> {
  const share = checkedLimits(limits ?? process);
  const isWithinProcess = share.piecesAtOnce <= process.piecesAtOnce && share.bytesAtOnce <= process.bytesAtOnce;
  if (!isWithinProcess) throw new RangeError('eligibility work: a share cannot pass the process limits');
  return share;
}

// Room held by one admitted piece, charged to its handler's account and to the process.
class HeldRoom implements Reservation {
  private isHeld = true;

  constructor(
    private readonly accounts: Account[],
    private reserved: number,
    private readonly roomChanged: () => void,
  ) {
    charge(accounts, 1, reserved);
  }

  get bytes(): number {
    return this.reserved;
  }

  shrink(lower: number): void {
    if (checkedBytes(lower) > this.reserved) throw new RangeError('eligibility work: a reservation never grows');
    if (this.isHeld) charge(this.accounts, 0, lower - this.reserved);
    this.reserved = lower;
    this.roomChanged();
  }

  release(): void {
    if (!this.isHeld) return;
    this.isHeld = false;
    charge(this.accounts, -1, -this.reserved);
    this.roomChanged();
  }
}

// Tells every admitted request, even when one of the calls throws: each holds a reservation that only its
// own request can release. The first error is thrown after all were told.
function tellAll(calls: (() => void)[]): void {
  let failure: { error: unknown } | null = null;
  for (const call of calls) {
    try {
      call();
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
}

class Gate implements WorkGate {
  private readonly process: Account;
  private readonly queue: Waiting[] = [];
  private isPumping = false;
  private needsPass = false;

  constructor(limits: WorkLimits) {
    this.process = { limits: checkedLimits(limits), pieces: 0, bytes: 0, queued: 0 };
  }

  get limits(): Readonly<WorkLimits> {
    return this.process.limits;
  }

  share(limits?: WorkLimits): WorkShare {
    const account: Account = { limits: shareLimits(this.process.limits, limits), pieces: 0, bytes: 0, queued: 0 };
    return {
      limits: account.limits,
      request: (bytes, admitted) => this.enqueue({ account, bytes: checkedBytes(bytes), admitted }),
      usage: () => usageOf(account),
    };
  }

  usage(): WorkUsage {
    return usageOf(this.process);
  }

  private enqueue(waiting: Waiting): Admission {
    this.queue.push(waiting);
    this.countQueued(waiting, 1);
    this.pump();
    return { withdraw: () => this.withdraw(waiting) };
  }

  private withdraw(waiting: Waiting): boolean {
    const index = this.queue.indexOf(waiting);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    this.countQueued(waiting, -1);
    this.pump();
    return true;
  }

  private countQueued(waiting: Waiting, change: number): void {
    waiting.account.queued += change;
    this.process.queued += change;
  }

  // Passes run one after another, never nested. Whatever changes the room or the queue while a pass or its
  // calls run (a release, a declared size, a withdrawal) only asks for one more pass, so a chain of
  // admissions that release at once cannot grow the stack. The admitted are told after their pass, so that
  // what they do never changes the queue under it.
  private pump(): void {
    this.needsPass = true;
    if (this.isPumping) return;
    this.isPumping = true;
    try {
      while (this.needsPass) {
        this.needsPass = false;
        tellAll(this.admitWhatFits());
      }
    } finally {
      this.isPumping = false;
    }
  }

  // One pass over the queue, by the rules at the top of this file. Returns the calls that tell the admitted.
  private admitWhatFits(): (() => void)[] {
    const calls: (() => void)[] = [];
    const passedOver = new Set<Account>();
    for (let index = 0; index < this.queue.length;) {
      const { account, bytes } = this.queue[index];
      if (passedOver.has(account) || !hasRoom(account, bytes)) {
        passedOver.add(account);
        index += 1;
      } else if (!hasRoom(this.process, bytes)) {
        break;
      } else {
        calls.push(this.admit(index));
      }
    }
    return calls;
  }

  private admit(index: number): () => void {
    const [waiting] = this.queue.splice(index, 1);
    this.countQueued(waiting, -1);
    const room = new HeldRoom([waiting.account, this.process], waiting.bytes, () => this.pump());
    return () => waiting.admitted(room);
  }
}

export function createWorkGate(limits: WorkLimits = PROCESS_WORK_LIMITS): WorkGate {
  return new Gate(limits);
}
