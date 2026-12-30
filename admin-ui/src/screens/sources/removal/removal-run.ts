// The removal of one source, as far as it can go now: the server says what comes next (`next` of its plan), and this
// does it, one step after the other. What a person agreed to is one plan, and that plan's `expect` is what is sent.
//
//   repair   lost removals are written back. Agreed to on its own: it is never a yes to the removal itself
//   remove   the source leaves the site. Agreed to with the plan that is sent
//   preview  of every page, waited for
//   compare  the server compares that preview; its cleanup may then take the files
//
// A preview whose work stopped halfway is not waited for as one that runs: the run says so, and goes on once a person
// had it finished (recovery/). The plan is then read anew and asked about.
//
// Nothing is remembered outside this page: after a reload another run asks for the plan and goes on from there. No
// React here: use-source-removals.ts gives it to the views, test/admin-ui/source-removal-run.test.js runs it in node.
import type { RemovalExpect, RemovePlan } from '../../../api/source-removal-types';
import { codeOf, isUndecided, planIn } from './answers';
import { isOwnChange } from './own-change';
import { type FollowedPreview, previewFollower } from './preview-follow';
import { type PreviewWork, operationIn } from './preview-work';

export type RemovalStep = 'repair' | 'remove' | 'preview' | 'compare';

/**
 * How a run ended. `waiting`: all is done but for the cleanup of the server; `done`: nothing is left. The others did
 * not finish: `blocked`: the plan says why; `differs`: the new preview is not as it should be; `incomplete`: the server
 * has the same step left after it.
 */
export type RemovalOutcome = 'blocked' | 'differs' | 'incomplete' | 'waiting' | 'done';

/** Why a plan is asked about once more; `closed`: a preview that had stopped halfway is over now. */
export type AskedAgain = 'repaired' | 'changed' | 'closed';

export interface RemovalFailure {
  code: string;
  message: string;
}

export type RemovalState =
  | { at: 'reading' }
  | { at: 'asking'; plan: RemovePlan; again: AskedAgain | null }
  | { at: 'working'; plan: RemovePlan; step: RemovalStep; making: PreviewWork | null }
  /** `preview` stopped halfway, and nothing goes on before it is finished. */
  | { at: 'stopped'; plan: RemovePlan; preview: PreviewWork }
  | { at: 'ended'; plan: RemovePlan; outcome: RemovalOutcome }
  | { at: 'failed'; plan: RemovePlan | null; error: RemovalFailure };

/** The whole run as the views read it; a new object after each change. */
export interface RemovalView {
  state: RemovalState;
  /** What this run did. */
  steps: readonly RemovalStep[];
  /** The preview this run made or waited for, once it is over. */
  preview: PreviewWork | null;
  /** What the server said when a plan was asked about once more, or that an answer was lost. */
  notice: string | null;
}

/** What a run asks of the server; every answer is checked before it is used. */
export interface RemovalServer {
  plan: (source: string) => Promise<unknown>;
  remove: (source: string, expect: RemovalExpect) => Promise<unknown>;
  /** Starts a preview of every page in place of `expected`, and of no other one. */
  startPreview: (expected: string | null) => Promise<unknown>;
  /** One recorded operation. */
  operation: (id: string) => Promise<unknown>;
  /** The jobs of the admin server, and the operations core recorded. */
  jobs: () => Promise<unknown>;
  operations: () => Promise<unknown>;
}

export interface RemovalWork {
  server: RemovalServer;
  site: string;
  source: string;
  /** Called after each change of `view`. */
  changed: () => void;
  /** Resolves after so many milliseconds. */
  pause?: (ms: number) => Promise<void>;
}

/** The plan that was agreed to is not the one of now. */
const CHANGED: ReadonlySet<string> = new Set(['SOURCE_REMOVE_CHANGED', 'CONFIG_CONFLICT']);
/** The preview that was to be replaced is not the one of now; it was left as it is. */
const PREVIEW_CHANGED = 'PREVIEW_CHANGED';
const LOST = 'An answer of the server was lost, so its plan was read again. Nothing was sent twice.';

const failureOf = (error: unknown): RemovalFailure => ({
  code: codeOf(error),
  message: error instanceof Error ? error.message : String(error),
});

/** The plan a state is about; null while the first one is read. */
export const planOf = (state: RemovalState): RemovePlan | null => (state.at === 'reading' ? null : state.plan);

export const isRepair = ({ expect }: RemovePlan): boolean => expect.repair.length > 0;

/** Whether the same step is still to be done: a request without an answer changed nothing that shows. */
const isSameStep = (a: RemovePlan, b: RemovePlan): boolean => stepKey(a) === stepKey(b);

const stepKey = ({ next, retired, inSettings, expect }: RemovePlan): string =>
  JSON.stringify([next, retired !== undefined, inSettings, expect.repair]);

/** The step that is sent for this plan. */
function stepOf(plan: RemovePlan): RemovalStep {
  if (isRepair(plan)) return 'repair';
  if (plan.next === 'preview') return 'preview';
  return plan.retired === undefined || plan.inSettings ? 'remove' : 'compare';
}

function endOf({ next }: RemovePlan): RemovalOutcome | null {
  if (next === 'blocked') return 'blocked';
  if (next === 'wait') return 'waiting';
  return next === 'done' ? 'done' : null;
}

const whyNoPreview = ({ state, error }: PreviewWork): string => {
  if (state === 'cancelled') return 'The preview was cancelled.';
  return error?.message ?? 'The server does not say why the preview failed.';
};

/** The preview ended without success: its own reason. */
class PreviewFailed extends Error {
  readonly code: string;

  constructor(preview: PreviewWork) {
    super(whyNoPreview(preview));
    this.code = preview.state === 'cancelled' ? 'PREVIEW_CANCELLED' : (preview.error?.code ?? 'PREVIEW_FAILED');
  }
}

/** The preview that was followed had stopped halfway, and is over now: the plan is read anew, whatever came of it. */
class PreviewClosed extends Error {
  readonly code = 'PREVIEW_CLOSED';
  readonly preview: PreviewWork;

  constructor(preview: PreviewWork) {
    super('The preview had stopped halfway.');
    this.preview = preview;
  }
}

const closedText = (preview: PreviewWork): string =>
  preview.state === 'succeeded'
    ? 'The preview was made after all.'
    : `The preview was not made: ${whyNoPreview(preview)}`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class RemovalRun {
  view: RemovalView = { state: { at: 'reading' }, steps: [], preview: null, notice: null };
  private readonly work: RemovalWork;
  private readonly previews: ReturnType<typeof previewFollower>;
  private plan: RemovePlan | null = null;
  /** Takes the yes to the plan that is shown; null: nothing is asked, or it was answered. */
  private accept: (() => void) | null = null;
  /**
   * The yes to the removal of the source, for the steps after it too: as long as nothing but these steps changed the
   * plan. A yes to a repair does not count.
   */
  private agreed = false;
  /** Why it has to be asked again; null: it was not asked yet. */
  private again: AskedAgain | null = null;
  /** An answer was lost: what this run did and what somebody else did cannot be told apart. */
  private isUnsure = false;
  private previewed = false;
  private waited = false;

  constructor(work: RemovalWork) {
    this.work = work;
    const { server, site, pause = sleep } = work;
    this.previews = previewFollower({ server, site, pause, show: (now) => this.showPreview(now) });
  }

  /** Shows the plan, waits for the yes, and goes as far as it can. Called once. */
  async run(): Promise<void> {
    try {
      await this.askPlan();
      for (;;) {
        const plan = this.plan!;
        const outcome = endOf(plan) ?? (await this.goOn(plan));
        if (outcome !== null) return this.enter({ at: 'ended', plan: this.plan!, outcome });
      }
    } catch (error) {
      this.enter({ at: 'failed', plan: this.plan, error: failureOf(error) });
    }
  }

  /** Before a question about a preview: one that stopped halfway is finished first, so nobody has to agree twice. */
  private async goOn(plan: RemovePlan): Promise<RemovalOutcome | null> {
    const isAsked = !this.agreed && plan.next === 'preview';
    // A list that cannot be read now is read again before anything is started.
    const stopped = isAsked ? await this.previews.stopped().catch(() => null) : null;
    if (stopped === null) return this.step(await this.agreedPlan(plan));
    return this.afterClosed((await this.previews.follow(stopped)).preview);
  }

  /** The yes to the plan that is shown. The first one counts; without a question it does nothing. */
  confirm(): void {
    const accept = this.accept;
    this.accept = null;
    accept?.();
  }

  private change(part: Partial<RemovalView>): void {
    this.view = { ...this.view, ...part };
    this.work.changed();
  }

  private enter(state: RemovalState): void {
    this.change({ state });
  }

  private async askPlan(): Promise<RemovePlan> {
    const { server, site, source } = this.work;
    this.plan = planIn(await server.plan(source), { site, source });
    return this.plan;
  }

  /** The plan once somebody agreed to it: at once when an earlier yes still counts. */
  private async agreedPlan(plan: RemovePlan): Promise<RemovePlan> {
    if (this.agreed) return plan;
    await new Promise<void>((resolve) => {
      this.accept = resolve;
      this.enter({ at: 'asking', plan, again: this.again });
    });
    this.agreed = !isRepair(plan);
    this.isUnsure = false;
    this.previewed = false;
    this.waited = false;
    this.change({ notice: null });
    return plan;
  }

  /** Null: go on with the plan as it is now. */
  private step(plan: RemovePlan): Promise<RemovalOutcome | null> {
    this.enter({ at: 'working', plan, step: stepOf(plan), making: null });
    return plan.next === 'preview' ? this.previewStep(plan) : this.removeStep(plan);
  }

  private async removeStep(before: RemovePlan): Promise<RemovalOutcome | null> {
    const { server, site, source } = this.work;
    try {
      this.plan = planIn(await server.remove(source, before.expect), { site, source });
    } catch (error) {
      if (!isUndecided(error)) return this.refused(error);
      await this.askWhatWasDone(before, error);
    }
    return isRepair(before) ? this.afterRepair(before) : this.afterRemove(before);
  }

  /** Nothing was written. A plan that changed is asked about again; one that is blocked by now says why itself. */
  private async refused(error: unknown): Promise<null> {
    const plan = await this.askPlan();
    if (!CHANGED.has(codeOf(error)) && plan.next !== 'blocked') throw error;
    this.askAgain('changed', failureOf(error).message);
    return null;
  }

  /** The source itself is asked about anew, whatever was agreed to before. */
  private afterRepair({ expect }: RemovePlan): null {
    const after = this.plan!;
    const isWrittenBack = !expect.repair.some((source) => after.expect.repair.includes(source));
    if (isWrittenBack) this.did('repair');
    this.askAgain(isWrittenBack ? 'repaired' : 'changed');
    return null;
  }

  private afterRemove(before: RemovePlan): RemovalOutcome | null {
    const after = this.plan!;
    if (isRepair(after) || after.retired === undefined) {
      this.askAgain('changed');
      return null;
    }
    this.did(stepOf(before));
    if (after.next === 'remove') return 'incomplete';
    this.keepYes(before, before.expect.preview);
    return null;
  }

  private did(step: RemovalStep): void {
    this.change({ steps: [...this.view.steps, step] });
  }

  private askAgain(why: AskedAgain, notice: string | null = this.view.notice): void {
    this.agreed = false;
    this.again = why;
    this.change({ notice });
  }

  /** The yes goes on when only the step that was sent changed the plan; `preview`: the release it should have. */
  private keepYes(before: RemovePlan, preview: string | null): void {
    if (this.isUnsure || !isOwnChange(before, this.plan!, preview)) this.askAgain('changed');
  }

  /** After a request without an answer: the plan of now says whether it was done. Thrown when it does not show. */
  private async askWhatWasDone(before: RemovePlan, error: unknown): Promise<void> {
    this.isUnsure = true;
    if (isSameStep(before, await this.askPlan())) throw error;
    this.change({ notice: LOST });
  }

  private async previewStep(before: RemovePlan): Promise<RemovalOutcome | null> {
    try {
      return await this.waitOrPreview(before);
    } catch (error) {
      if (error instanceof PreviewClosed) return this.afterClosed(error.preview);
      throw error;
    }
  }

  /** What was agreed to was about the time before it stopped: the plan of now is asked about, whatever came of it. */
  private async afterClosed(preview: PreviewWork): Promise<null> {
    await this.askPlan();
    this.askAgain('closed', closedText(preview));
    return null;
  }

  private async waitOrPreview(before: RemovePlan): Promise<RemovalOutcome | null> {
    if (this.previewed) return 'differs';
    const unfinished = await (this.waited ? this.previews.stopped() : this.previews.unfinished());
    if (unfinished === null) return this.ownPreview(before);
    // Perhaps of a page that was closed. Whether it will do is seen in the plan after it.
    this.waited = true;
    const made = this.succeeded(await this.follow(unfinished));
    const after = await this.askPlan();
    // It may be somebody else's: comparing it is agreed to, replacing a newer one is not.
    this.keepYes(before, after.next === 'preview' ? before.expect.preview : made.release);
    return null;
  }

  private async ownPreview(before: RemovePlan): Promise<null> {
    this.previewed = true;
    const made = await this.makePreview(before);
    if (made?.error?.code === PREVIEW_CHANGED) return this.previewChanged(made.error);
    if (made !== null) this.succeeded(made);
    await this.askPlan();
    if (made !== null) this.did('preview');
    this.keepYes(before, made?.release ?? before.expect.preview);
    return null;
  }

  /** Somebody made another preview meanwhile, and this run made none: the plan of now is asked about. */
  private async previewChanged({ message }: RemovalFailure): Promise<null> {
    await this.askPlan();
    this.askAgain('changed', message);
    return null;
  }

  /** Null: its answer was lost, and the plan does not ask for a preview any more. */
  private async makePreview({ expect }: RemovePlan): Promise<PreviewWork | null> {
    const { server, site } = this.work;
    try {
      return await this.follow(operationIn(await server.startPreview(expect.preview), site));
    } catch (error) {
      if (!isUndecided(error)) throw error;
      return this.findPreview(error);
    }
  }

  /** After a request without an answer: the preview may still be made, or be there already. */
  private async findPreview(error: unknown): Promise<PreviewWork | null> {
    this.isUnsure = true;
    this.change({ notice: LOST });
    const running = await this.previews.unfinished();
    if (running !== null) return this.follow(running);
    if ((await this.askPlan()).next === 'preview') throw error;
    return null;
  }

  /** The preview once it is over. The one place that waits for it: thrown when it had stopped halfway. */
  private async follow(preview: PreviewWork): Promise<PreviewWork> {
    const { preview: ended, wasStopped } = await this.previews.follow(preview);
    if (wasStopped) throw new PreviewClosed(ended);
    return ended;
  }

  private showPreview({ preview, wasStopped }: FollowedPreview): void {
    const { state } = this.view;
    if (state.at === 'working' && !wasStopped) this.enter({ ...state, making: preview });
    if (state.at !== 'stopped' && wasStopped) this.enter({ at: 'stopped', plan: this.plan!, preview });
  }

  private succeeded(preview: PreviewWork): PreviewWork {
    this.change({ preview });
    if (preview.state !== 'succeeded') throw new PreviewFailed(preview);
    return preview;
  }
}
