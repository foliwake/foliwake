// The proof strip of Pages (approved mock, NOTES.md §3–4): the register line's two segments (sources →
// preview, preview → live) and the one action, which changes with the state. Each segment shows its state by
// colour and by stroke, with a short label, so colour is never the only cue. Pure:
// test/admin-ui/strip-state.test.js runs it in node.
import type { Step1, Step2, Step3 } from '../path/path-state';

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

export type SegmentState = 'done' | 'waiting' | 'held' | 'failed' | 'none' | 'running';

export interface Segment {
  state: SegmentState;
  label: string | null;
}

export interface StripFacts {
  one: Pick<Step1, 'state' | 'waiting' | 'notes'>;
  two: Pick<Step2, 'state' | 'differing'>;
  three: Pick<Step3, 'state'>;
  /** The last preview update failed (and none runs). */
  previewFailed: boolean;
  /** A source's latest update failed (stale) and is not paused. */
  sourceHeldUp: boolean;
}

/** Sources → preview: done, edits waiting, held up (amber), failed (crimson) or nothing yet. */
export function sourcesSegment(facts: StripFacts): Segment {
  const { one, two } = facts;
  if (one.state === 'running') return { state: 'running', label: 'Updating…' };
  if (facts.previewFailed) return { state: 'failed', label: 'Preview failed' };
  const blocked = one.state === 'access' || one.state === 'unreachable' || facts.sourceHeldUp;
  if (blocked) return { state: 'held', label: 'Held up' };
  if (one.waiting > 0) return { state: 'waiting', label: plural(one.waiting, 'edit') };
  if (two.state === 'none') return { state: 'none', label: null };
  return { state: 'done', label: null };
}

/** Preview → live: done, pages to publish, publishing or nothing yet. */
export function liveSegment(facts: StripFacts): Segment {
  const { two, three } = facts;
  if (three.state === 'publishing') return { state: 'running', label: 'Publishing…' };
  if (two.state === 'none') return { state: 'none', label: null };
  if (two.differing > 0) return { state: 'waiting', label: `${two.differing} to publish` };
  return { state: 'done', label: null };
}

export type StripAction =
  /** Nothing to press here: the pages come from a project folder, and the list below says how. */
  | { kind: 'send' }
  | { kind: 'first' }
  | { kind: 'update'; count: number }
  | { kind: 'updating' }
  | { kind: 'publish'; count: number }
  | { kind: 'publishing'; count: number };

export interface ActionFacts {
  hasPreview: boolean;
  /** A source waits for its first pages from a project folder. */
  awaitsPages: boolean;
  previewRunning: boolean;
  publishRunning: boolean;
  /** Pages that differ from live in the preview. */
  differing: number;
  /** Pages the selection publishes. */
  selected: number;
  /** Pages waiting in the sources, and whether «Update preview» is offered now. */
  waiting: number;
  updateOffered: boolean;
  /** Pages of the publication that runs. */
  publishing: number;
}

/** The one action of the strip: what the next step is. Null once nothing is waiting. */
export function stripAction(facts: ActionFacts): StripAction | null {
  if (facts.publishRunning) return { kind: 'publishing', count: facts.publishing };
  if (facts.previewRunning) return { kind: 'updating' };
  if (!facts.hasPreview) return { kind: facts.awaitsPages ? 'send' : 'first' };
  if (facts.differing > 0) return { kind: 'publish', count: facts.selected };
  if (facts.updateOffered) return { kind: 'update', count: facts.waiting };
  return null;
}

/**
 * The note under the action: the rule said once, or why there is nothing to do. `choosingForGraph`: the ticks of
 * the list are those of the storage graph now, so publishing waits.
 */
export function actionNote(action: StripAction | null, firstSource: string | null, choosingForGraph = false): string {
  if (!action) return 'Nothing waiting to publish.';
  if (action.kind === 'publish' && choosingForGraph) {
    return 'You are choosing pages for the storage graph. Cancel that to publish.';
  }
  if (action.kind === 'send') return 'Waiting for your pages.';
  if (action.kind === 'first') return firstSource ? `Builds from ${firstSource}.` : 'Builds from your sources.';
  if (action.kind === 'publishing') return 'Live changes at the commit.';
  return 'Live changes only when you publish.';
}

/** «09:45» today, «3 Dec» before: the strip's figure for a time. */
export function stripTime(at: string | null, now = new Date()): string {
  if (!at) return '—';
  const date = new Date(at);
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
