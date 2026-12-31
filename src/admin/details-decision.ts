// One decision about the lists of old operations while it is carried out, and how it ended. This is the one truth
// about it: the page asks for it, also after a reload or when the answer to the decision was lost. It is in memory.
// After a restart nothing runs, and the site's database has every decision that was approved, by its ID.
import type { Decision, DecisionResult } from '../operations/detail-removal/decide.js';
import type { DecisionParent } from '../operations/detail-removal/look-in-child.js';
import { noAnswer, refusalOf, siteGone } from './details-refusals.js';
import type { ApiError } from './errors.js';

/** How long the page tells how a decision ended. */
const TOLD_FOR_MS = 24 * 60 * 60 * 1000;

export interface DecisionRecord {
  /** The submission: the page made it when the button was pressed. */
  id: string;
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

export class RunningDecision {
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
    const { id, choice } = options.decision;
    this.record = { id, choice, since: nowText(), step: 'asked', end: null };
    this.approved = new Promise((resolve, reject) => {
      this.#approve = resolve;
      this.#refuse = reject;
    });
    this.ended = this.#run();
  }

  get isRunning(): boolean {
    return this.record.step !== 'ended';
  }

  /** Whether this is the same submission, sent again. */
  isSame({ choice, by }: Decision): boolean {
    const { decision } = this.options;
    return decision.choice === choice && decision.by === by;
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
    const { carryOut, stopping, onFailure } = this.options;
    try {
      const result = await carryOut(parent);
      if (result !== null) return refusalOf(result);
      return stopping.aborted ? this.#refusalWithoutAnswer() : siteGone();
    } catch (error) {
      onFailure(error);
      return this.#refusalWithoutAnswer();
    }
  }

  /** The process is gone, so what the database has is how it ended; null: the approval is there. */
  #refusalWithoutAnswer(): ApiError | null {
    const { stopping, isStored } = this.options;
    if (!this.#hadYes) return noAnswer(false, stopping.aborted);
    try {
      return isStored() ? null : noAnswer(false, stopping.aborted);
    } catch {
      return noAnswer(true, stopping.aborted);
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
    if (refusal === null && this.record.step === 'asked') this.#noteApproval();
    const isApproved = this.record.step === 'approved';
    const isUnknown = refusal?.code === 'OPERATION_DETAILS_UNKNOWN';
    const text = isApproved ? null : (refusal?.message ?? null);
    this.record.end = { at: nowText(), isApproved: isApproved || (isUnknown ? null : false), text };
    this.record.step = 'ended';
    if (refusal !== null && !isApproved) this.#refuse(refusal);
  }
}
