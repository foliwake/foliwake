// The words and numbers of a running, stopped, failed or finished storage move that do not need React: the
// places' names, the four steps and their state, how far the line is inked, the measured time left and the
// failure's headline. Kept apart so a test reads them without a browser. Nothing here is made up: the time
// left is measured from what this page saw copied, and is not shown before there is enough to measure.
import type { MoveStep, MoveView } from '../../../api/storage-move-types';
import type { StorageKind } from '../../../api/storage-types';
import { clock, day } from '../../../lib/time';
import { fileCount } from '../summary-texts';
import { KIND_NAME } from '../storage-kind';

/** A kind's name when both places are of that kind ("the new R2 bucket"). */
const SAME_KIND_NAME: Record<Exclude<StorageKind, 'local'>, string> = {
  r2: 'R2 bucket',
  s3: 'S3 bucket',
  other: 'bucket',
};

export type Side = 'from' | 'to';

/** "this server’s disk", "Cloudflare R2"; "the new R2 bucket" when both places are of the same kind. */
export function placeName(move: Pick<MoveView, 'from' | 'to'>, side: Side): string {
  const kind = move[side].kind;
  if (move.from.kind !== move.to.kind || kind === 'local') return KIND_NAME[kind];
  return `the ${side === 'to' ? 'new' : 'old'} ${SAME_KIND_NAME[kind]}`;
}

/** A name at the start of a line: "This server’s disk", "The new R2 bucket". */
export function capitalized(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Whether the move runs, or will run again by itself: the page polls it every second. */
export function isActive(move: MoveView | null): boolean {
  return move !== null && ['running', 'stopping', 'finishing', 'cancelling'].includes(move.state);
}

/** Whether the move waits for the owner: stopped, or failed (a stalled run is failed). */
export function isPaused(move: MoveView | null): boolean {
  return move !== null && (move.state === 'stopped' || move.state === 'failed');
}

/**
 * Whether a newly read move changes the summary: a run that ends, stops or fails, and a move that is first
 * seen already finished (a small move can be done before the first read after its start).
 */
export function settlesSummary(before: MoveView | null, move: MoveView | null): boolean {
  if (!move || isActive(move)) return false;
  if (isActive(before)) return true;
  return before?.id !== move.id || before.state !== move.state;
}

export type StepState = 'done' | 'run' | 'paused' | 'failed' | 'todo';

export interface StepLine {
  id: MoveStep;
  name: string;
  /** What the step does, or how far it is. */
  sub: string;
  state: StepState;
}

export const STEPS: readonly MoveStep[] = ['copy', 'verify', 'switch', 'caches'];

const of = (n: number, total: number | null) =>
  total === null ? `${n.toLocaleString('en-US')} so far` : `${n.toLocaleString('en-US')} of ${fileCount(total)}`;

function stepName(id: MoveStep, site: string, move: MoveView): string {
  if (id === 'copy') return 'Copy files';
  if (id === 'verify') return 'Check every file arrived intact';
  if (id === 'switch') return `Switch ${site} to ${placeName(move, 'to')}`;
  return 'Refresh caches';
}

function stepSub(id: MoveStep, move: MoveView): string {
  const { objects } = move;
  if (id === 'copy') return of(objects.copied, objects.total);
  if (id === 'verify')
    return move.step === 'verify' ? of(objects.verified, objects.total) : 'Same count, same contents';
  if (id === 'switch') return 'Live and preview use the copies';
  return 'So visitors get the new copies';
}

/** The state of the step the move is at. */
function currentState(move: MoveView): StepState {
  if (move.state === 'failed') return 'failed';
  if (move.state === 'stopped') return 'paused';
  return move.state === 'done' ? 'done' : 'run';
}

function stateAt(index: number, move: MoveView): StepState {
  if (move.state === 'done') return 'done';
  const at = STEPS.indexOf(move.step);
  if (index < at) return 'done';
  return index === at ? currentState(move) : 'todo';
}

/** The four steps with what each does and where the move is. */
export function stepLines(site: string, move: MoveView): StepLine[] {
  return STEPS.map((id, index) => ({
    id,
    name: stepName(id, site, move),
    sub: stepSub(id, move),
    state: stateAt(index, move),
  }));
}

/** A share of `done` in `total` (0 without a total). */
function share(done: number, total: number | null): number {
  if (!total) return 0;
  return Math.min(1, done / total);
}

/** How far the line From → To is inked: most of it is the copy, the rest the steps after it. */
export function inkedShare(move: MoveView): number {
  if (move.state === 'done') return 1;
  const copied = move.bytes.total
    ? share(move.bytes.copied, move.bytes.total)
    : share(move.objects.copied, move.objects.total);
  if (move.step === 'copy') return copied * 0.85;
  if (move.step === 'verify') return 0.85 + share(move.objects.verified, move.objects.total) * 0.05;
  return move.step === 'switch' ? 0.92 : 0.97;
}

/** What this page saw copied, and when. */
export interface CopySample {
  at: number;
  bytes: number;
}

/** Ten seconds of copying, at least, before a time left is said. */
const MEASURE_MS = 10_000;

/** "About 4 minutes left", measured from the samples; null until there is enough to measure. */
export function timeLeft(move: MoveView, samples: readonly CopySample[]): string | null {
  if (move.state !== 'running' || move.step !== 'copy' || move.bytes.total === null) return null;
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || last.at - first.at < MEASURE_MS || last.bytes <= first.bytes) return null;
  const perMs = (last.bytes - first.bytes) / (last.at - first.at);
  const minutes = Math.ceil((move.bytes.total - move.bytes.copied) / perMs / 60_000);
  if (minutes <= 1) return 'Less than a minute of copying left.';
  return `About ${minutes} minutes of copying left.`;
}

const STEP_VERB: Record<MoveStep, string> = {
  copy: 'copying',
  verify: 'checking the files',
  switch: 'switching over',
  caches: 'refreshing caches',
};

/** "The move stopped while copying."; a run whose process is gone stopped unexpectedly. */
export function failedHeadline(move: MoveView): string {
  if (move.stalled) return 'The move stopped unexpectedly.';
  return `The move stopped while ${STEP_VERB[move.step]}.`;
}

/** "today at 10:46", "on 3 Dec at 10:46". */
export function doneWhen(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const time = clock(date);
  return sameDay(date, now) ? `today at ${time}` : `on ${day(date, now)} at ${time}`;
}

function sameDay(a: Date, b: Date): boolean {
  return a.toDateString() === b.toDateString();
}

/** "1,284 of 3,912 files are on Cloudflare R2." */
export function copiedLine(move: MoveView): string {
  const { copied, total } = move.objects;
  const count = total === null ? fileCount(copied) : `${copied.toLocaleString('en-US')} of ${fileCount(total)}`;
  const verb = copied === 1 && total === null ? 'is' : 'are';
  return `${count} ${verb} on ${placeName(move, 'to')}.`;
}

/** Resume goes on from the next file; files already copied are checked, not copied again. */
export function resumeHint(move: MoveView): string {
  if (move.serving === 'to') return 'Resume finishes the last steps.';
  const next = (move.objects.copied + 1).toLocaleString('en-US');
  if (move.step !== 'copy') return 'Resume goes on where the move stopped; copied files are checked, not copied again.';
  return `Resume goes on from file ${next}; copied files are checked, not copied again.`;
}
