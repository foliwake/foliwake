// The words of taking a source out of a site for good that do not need React: what goes and what stays, the question,
// the steps and how a run ended. Reasons and warnings are the server's own words. Kept apart so a test reads them
// without a browser.
import type { RemovePlan } from '../../../api/source-removal-types';
import { type RemovalStep, coveredBy, isRepair } from './plan-steps';
import type { PreviewWork } from './preview-work';
import { day, when } from '../../../lib/time';
import type { StepLine, StepState } from '../../storage/run/run-texts';
import { formatBytes } from '../../storage/summary-texts';
import { type RemovalOutcome, type RemovalState, type RemovalView, planOf } from './removal-run';

const counted = (n: number, one: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : `${one}s`}`;

export const quoted = (names: readonly string[]): string => names.map((name) => `“${name}”`).join(', ');

/** "on 5 Jan or soon after"; "with the next cleanup" once that day has come. */
export function filesGoText(removableAfter: string | null, now: Date = new Date()): string {
  const date = removableAfter === null ? null : new Date(removableAfter);
  if (date === null || Number.isNaN(date.getTime())) return 'about a week after the removal';
  return date <= now ? 'with the next cleanup' : `on ${day(date, now)} or soon after`;
}

function filesLine({ files, retired }: RemovePlan, now: Date): string {
  if (files.snapshots === 0 && files.bytes === 0) return 'No files: the server keeps none of it';
  const goes = filesGoText(retired ? files.removableAfter : null, now);
  return `Its files on this server (${counted(files.snapshots, 'snapshot')}, ${formatBytes(files.bytes)}): ${goes}`;
}

/** What leaves the site and this server. */
export function goesLines(plan: RemovePlan, now: Date = new Date()): string[] {
  const { inSettings, pages } = plan;
  return [
    ...(inSettings ? ['Its entry in the site’s settings'] : []),
    pages.previewOnly === 0 ? 'No page: the preview has none of its own' : counted(pages.previewOnly, 'preview page'),
    filesLine(plan, now),
  ];
}

/** What is not touched. */
export function staysLines({ pages, credentials }: RemovePlan): string[] {
  const live =
    pages.live === 0 ? 'Live: it shows no page of this source' : `Live: ${counted(pages.live, 'page')} of it`;
  const only = `Credentials only this source used: ${credentials.join(', ')}. Remove them yourself if you like`;
  return [
    live,
    'Everything at the provider: nothing is deleted there',
    ...(pages.owned === 0 ? [] : [`The ids of its ${counted(pages.owned, 'page')}: they are never used again`]),
    ...(credentials.length === 0 ? [] : [only]),
  ];
}

const titleOfAsking = (plan: RemovePlan, name: string): string => {
  if (isRepair(plan)) return 'Write back lost removals?';
  return plan.retired === undefined ? `Remove ${name} for good?` : `Finish the removal of ${name}?`;
};

const ENDED: Readonly<Record<RemovalOutcome, (name: string) => string>> = {
  blocked: (name) => `${name} cannot be removed yet`,
  differs: (name) => `The removal of ${name} is not finished`,
  incomplete: (name) => `The removal of ${name} is not finished`,
  waiting: (name) => `${name} is removed`,
  done: (name) => `${name} is removed`,
};

/** Nothing of the removal was done yet when the source is still one of the site. */
const titleOfStopped = ({ retired }: RemovePlan, name: string): string =>
  retired === undefined ? 'A preview stopped halfway' : `The removal of ${name} stopped halfway`;

/** The title of the dialog. */
export function titleOf(state: RemovalState, name: string): string {
  if (state.at === 'asking') return titleOfAsking(state.plan, name);
  if (state.at === 'ended') return ENDED[state.outcome](name);
  if (state.at === 'working') return state.step === 'repair' ? 'Writing back lost removals' : `Removing ${name}`;
  if (state.at === 'failed') return `The removal of ${name} stopped`;
  if (state.at === 'stopped') return titleOfStopped(state.plan, name);
  return `Remove ${name}`;
}

/** Why a plan is shown and asked about once more. */
export function againText(state: Extract<RemovalState, { at: 'asking' }>): string | null {
  if (state.again === 'repaired') {
    return 'The lost removals were written back, and nothing else was done. This is about the source itself.';
  }
  if (state.again === 'closed') return 'What had stopped halfway is finished. This is the plan of now.';
  return state.again === 'changed'
    ? 'Something changed, or may have changed, since you agreed. Please read the plan again.'
    : null;
}

/** Where the preview is, as far as the server tells. */
function makingNote(making: PreviewWork | null): string {
  if (making === null) return 'Starting…';
  if (making.step === 'checking') return 'Checking every page…';
  return making.step === 'preparing' ? 'Preparing it…' : 'Waiting for its turn…';
}

/** What follows the yes to a plan, by the steps it covers. */
export function thenText(plan: RemovePlan): string {
  if (coveredBy(plan).includes('preview')) {
    return 'Then a preview of every page is made and compared, before any file goes.';
  }
  return 'Then the preview is compared, before any file goes.';
}

/** What a run did before it was blocked; null: nothing. */
export function doneText(steps: readonly RemovalStep[]): string | null {
  if (steps.length === 0) return null;
  if (steps.includes('remove')) return 'The source was taken out of the site. That stays.';
  return steps.includes('repair') ? 'The lost removals were written back. That stays.' : 'What was done stays.';
}

const STEP_NAME: Readonly<Record<Exclude<RemovalStep, 'repair'>, string>> = {
  remove: 'Take the source out',
  preview: 'Make a preview of every page',
  compare: 'Compare the preview',
};

/** What of the removal is behind it, by the server's plan and by what this run did. */
function doneSteps({ state, steps }: RemovalView): ReadonlySet<RemovalStep> {
  const done = new Set(steps);
  const plan = planOf(state);
  if (plan?.retired && !plan.inSettings) done.add('remove');
  if (plan?.preview?.checked) done.add('preview').add('compare');
  if (plan?.preview?.problem === null && plan.preview.release !== null) done.add('preview');
  return done;
}

function currentStep({ state }: RemovalView): RemovalStep | null {
  if (state.at === 'working') return state.step;
  if (state.at === 'stopped') return 'preview';
  if (state.at === 'failed') return state.plan?.next === 'preview' ? 'preview' : null;
  if (state.at === 'ended' && state.outcome === 'differs') return 'compare';
  return state.at === 'ended' && state.outcome === 'incomplete' ? 'remove' : null;
}

const CURRENT: Readonly<Partial<Record<RemovalState['at'], StepState>>> = { working: 'run', stopped: 'paused' };

/** The three steps of the removal, and where it is. */
export function stepLines(view: RemovalView): StepLine[] {
  const done = doneSteps(view);
  const current = currentStep(view);
  const { state } = view;
  const stateOf = (step: RemovalStep): StepState => {
    if (step === current) return CURRENT[state.at] ?? 'failed';
    return done.has(step) ? 'done' : 'todo';
  };
  return (Object.keys(STEP_NAME) as (keyof typeof STEP_NAME)[]).map((id) => {
    const isRunningPreview = id === 'preview' && state.at === 'working' && state.step === 'preview';
    const sub = isRunningPreview ? makingNote(state.making) : '';
    return { id, name: STEP_NAME[id], sub, state: stateOf(id) };
  });
}

const WORKING: Readonly<Record<RemovalStep, string>> = {
  repair: 'Writing back the lost removals…',
  remove: 'Taking the source out of the site…',
  preview: 'Making a preview of every page…',
  compare: 'Comparing the preview…',
};

/** A removal whose preview stopped halfway, for its row and its dialog. */
export const STOPPED = { title: 'Removal stopped halfway', note: 'the preview of every page did not get to its end' };

/** One line for a screen reader after each change; also what the row says while the dialog is closed. */
export function statusText({ state }: RemovalView): string {
  if (state.at === 'reading') return 'Reading what the removal would do…';
  if (state.at === 'working') return WORKING[state.step];
  if (state.at === 'failed') return `Stopped: ${state.error.message}`;
  if (state.at === 'stopped' && state.plan.retired === undefined) return 'A preview of this site stopped halfway.';
  if (state.at === 'stopped') return `${STOPPED.title}: ${STOPPED.note}.`;
  if (state.at === 'asking') return 'The plan is shown. Nothing goes on before you agree to it.';
  return endText(state.plan, state.outcome);
}

/** What the end of a run means. */
export function endText(plan: RemovePlan, outcome: RemovalOutcome, now: Date = new Date()): string {
  if (outcome === 'blocked') return 'Nothing can be done before this is settled:';
  if (outcome === 'incomplete') return 'The server has a step left that it could not do.';
  if (outcome === 'differs') return 'The new preview is not as it should be. No file goes before it is.';
  if (outcome === 'done') return 'Nothing is left to do: the source and its files are gone.';
  return `Its files go ${filesGoText(plan.files.removableAfter, now)}. There is nothing left to do here.`;
}

/** "Taken out today 09:31."; null: it was not yet. */
export function takenOutText({ retired }: RemovePlan, now: Date = new Date()): string | null {
  return retired === undefined ? null : `Taken out ${when(retired.at, now)}.`;
}
