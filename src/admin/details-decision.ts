// One decision about the lists of old operations while it is carried out, and how it ended. This is the one truth
// about it: the page asks for it, also after a reload or when the answer to the decision was lost. It is in memory.
// After a restart nothing runs, and the site's database has every decision that was approved, by its ID.
import type { Decision, DecisionResult } from '../operations/detail-removal/decide.js';
import type { DecisionParent } from '../operations/detail-removal/look-in-child.js';
import { isUnknown, noAnswer, refusalOf, siteGone, unknownOutcome } from './details-refusals.js';
import type { Use } from './details-tickets.js';
import type { ApiError } from './errors.js';

/** How long the page tells how a decision ended. */
const TOLD_FOR_MS = 24 * 60 * 60 * 1000;

export interface DecisionRecord {
  choice: Decision['choice'];
  since: string;
  /** `asked`: the site is read again, nothing is approved yet. `approved`: the choice holds, and the lists go. */
  step: 'asked' | 'approved' | 'ended';
  /** How it ended; `isApproved` null: nobody knows. `text`: why it was not approved. */
  end: { at: string; isApproved: boolean | null; text: string | null } | null;
}

/** Does the work in the process of the decision; null: there is no such site any more, or it was ended first. */
type CarryOut = (parent: DecisionParent) => Promise<DecisionResult | null>;

export interface DecisionOptions {
  decision: Decision;
  /** Whether the account that decides may still do so. */
  isAllowed: () => Promise<boolean>;
  carryOut: CarryOut;
  /** Whether the approval of this submission is in the database. */
  isStored: () => boolean;
  /** Set when the server ends. */
  stopping: AbortSignal;
  /** What went wrong, for the log only. */
  onFailure: (error: unknown) => void;
}

const nowText = (): string => new Date().toISOString();

function endOf(refusal: ApiError | null): DecisionRecord['end'] {
  if (refusal === null) return { at: nowText(), isApproved: true, text: null };
  return { at: nowText(), isApproved: isUnknown(refusal) ? null : false, text: refusal.message };
}

/** A submission that uses its ticket up without beginning anything. */
export function refusedAtOnce(choice: Decision['choice'], refusal: ApiError): Use {
  const approved = Promise.reject(refusal);
  approved.catch(() => {}); // whoever submitted it waits for it, or has gone
  return { record: { choice, since: nowText(), step: 'ended', end: endOf(refusal) }, approved };
}

export class RunningDecision implements Use {
  readonly record: DecisionRecord;
  /** Resolves when the choice is approved; rejects with the reason when it is not. */
  readonly approved: Promise<void>;
  /** Resolves when nothing is done any more. */
  readonly ended: Promise<void>;
  /** The process had the last yes of the server: from then on it may write the approval. */
  #hadYes = false;
  #approve!: () => void;
  #refuse!: (reason: ApiError) => void;

  constructor(private readonly options: DecisionOptions) {
    const { choice } = options.decision;
    this.record = { choice, since: nowText(), step: 'asked', end: null };
    this.approved = new Promise((resolve, reject) => {
      this.#approve = resolve;
      this.#refuse = reject;
    });
    this.ended = this.#run();
  }

  get isRunning(): boolean {
    return this.record.step !== 'ended';
  }

  isTold(now = Date.now()): boolean {
    const { end } = this.record;
    return end === null || now - Date.parse(end.at) < TOLD_FOR_MS;
  }

  async #run(): Promise<void> {
    const parent = { mayApprove: () => this.#mayApprove(), onApproved: () => this.#noteApproval() };
    this.#end(await this.#refusalAfter(parent));
  }

  async #refusalAfter(parent: DecisionParent): Promise<ApiError | null> {
    return this.#checked(await this.#carriedOut(parent));
  }

  /** What the process says; null: the choice was approved. */
  async #carriedOut(parent: DecisionParent): Promise<ApiError | null> {
    const { carryOut, stopping, onFailure } = this.options;
    try {
      const result = await carryOut(parent);
      if (result !== null) return refusalOf(result);
      return stopping.aborted ? noAnswer(this.#hadYes, true) : siteGone();
    } catch (error) {
      onFailure(error);
      return noAnswer(this.#hadYes, stopping.aborted);
    }
  }

  /** An approval in the database stands above every refusal; null: it is there. */
  #checked(refusal: ApiError | null): ApiError | null {
    if (refusal === null || this.record.step === 'approved') return null;
    try {
      return this.options.isStored() ? null : refusal;
    } catch {
      return this.#hadYes ? unknownOutcome() : refusal; // without the last yes nothing can have been written
    }
  }

  async #mayApprove(): Promise<boolean> {
    const isAllowed = await this.options.isAllowed();
    this.#hadYes = isAllowed && !this.options.stopping.aborted;
    return this.#hadYes;
  }

  #noteApproval(): void {
    this.record.step = 'approved';
    this.#approve();
  }

  /** What comes after the approval does not take it back: the journal of the site says how the removal ended. */
  #end(refusal: ApiError | null): void {
    if (refusal === null) this.#noteApproval();
    else this.#refuse(refusal);
    this.record.end = endOf(refusal);
    this.record.step = 'ended';
  }
}
