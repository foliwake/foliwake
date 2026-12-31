// What the first submission with a ticket began. It exists before anything is looked up or waited for, so that every
// refusal on the way, also that of an account without authority or of a site that cannot be resolved, is the outcome
// for good: the same submission, sent again when that has changed, is not a new one.
import type { Choice } from '../operations/detail-removal/records.js';
import { type DecisionRecord, type RunningDecision, endOf } from './details-decision.js';
import { noAnswer } from './details-refusals.js';
import type { Use } from './details-tickets.js';
import { ApiError } from './errors.js';

export class Attempt implements Use {
  readonly approved: Promise<void>;
  #running: RunningDecision | null = null;
  readonly #before: DecisionRecord;

  /** `begin`: checks what a decision needs and begins it; it throws the refusal. */
  constructor(
    choice: Choice,
    begin: () => Promise<RunningDecision>,
    private readonly onFailure: (error: unknown) => void,
  ) {
    this.#before = { choice, since: new Date().toISOString(), step: 'asked', end: null };
    this.approved = this.#carry(begin);
    this.approved.catch(() => {}); // whoever submitted it waits for it, or has gone
  }

  get record(): DecisionRecord {
    return this.#running?.record ?? this.#before;
  }

  async #carry(begin: () => Promise<RunningDecision>): Promise<void> {
    try {
      this.#running = await begin();
    } catch (error) {
      throw this.#refused(error);
    }
    await this.#running.approved;
  }

  /** The reason of anything else than a refusal is only for the log. */
  #refused(error: unknown): ApiError {
    const isRefusal = error instanceof ApiError;
    if (!isRefusal) this.onFailure(error);
    const refusal = isRefusal ? error : noAnswer(false, false);
    this.#before.end = endOf(refusal);
    this.#before.step = 'ended';
    return refusal;
  }
}
