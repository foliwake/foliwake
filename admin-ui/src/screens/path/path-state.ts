// The path strip of Pages and Overview (design 2026-11-13, §2–§4): what each of its three steps — the source,
// the preview, live — says and offers, decided from what the screen has read. Pure (no React, type
// imports only) so the states of §4 are tested directly (test/admin-ui/path-state.test.js).
//
// Card 1 counts the pages waiting: edits in the sources (GET …/pending) and pages already fetched but not
// in the preview (the release view's `waiting`), and pages that show older data than there is now (its `dataUpdated`,
// the mark «Data updated»); its one action updates the preview from every enabled
// source («Update preview (N)», the one verb for it everywhere). Card 2 is the
// prepared preview, card 3 live. Publish rules are not decided here: the footer's blocked reasons
// and the confirmation stay as they were.
import type { BlockedReason, Job, PendingChange, PendingView, ReleaseView, SourcePendingView, SourceView } from '../../api/types';
import type { Tone } from '../../components/icons';
import { NOTHING_SENT_REASON, waitingForPush } from '../sources/cli-push';

type View = Extract<ReleaseView, { available: true }>;

/** Codes that mean the source refused this server's credentials or folder (step1.access). */
export const ACCESS_CODES: ReadonlySet<string> = new Set(['SOURCE_UNAUTHORIZED', 'SOURCE_FORBIDDEN', 'SOURCE_CONFIG_INVALID']);

const DRIVE_PLUGINS: ReadonlySet<string> = new Set(['google-drive-markdown', 'google-docs']);

/** Blocked reasons after which the preview must be rebuilt even when no source has an edit. */
const REBUILD: ReadonlySet<string> = new Set(['SNAPSHOT_CHANGED', 'CODE_CHANGED', 'NO_PREVIEW', 'PREVIEW_UNVERIFIED']);


/** How the sources are named in the strip: «Google Drive» (every snapshot source is on Drive), the one source's name, or «your sources». */
export function sourceLabel(sources: readonly Pick<SourceView, 'plugin' | 'displayName' | 'enabled' | 'mode'>[]): { long: string; short: string } {
  const used = sources.filter((s) => s.enabled);
  if (used.length > 0 && used.every((s) => DRIVE_PLUGINS.has(s.plugin))) return { long: 'Google Drive', short: 'Drive' };
  const [only] = used;
  if (used.length === 1 && only) return { long: only.displayName, short: only.displayName };
  return { long: 'your sources', short: 'the sources' };
}

type NoteKind = 'unreachable' | 'access' | 'unsupported' | 'busy';

/** What a source's answer other than `ok` means for the strip. */
function noteKind(answer: Pick<SourcePendingView, 'status' | 'code'>): NoteKind {
  if (answer.status === 'busy') return 'busy';
  if (answer.status === 'unsupported') return 'unsupported';
  return ACCESS_CODES.has(answer.code ?? '') ? 'access' : 'unreachable';
}

export type Step1State =
  /** No answer yet (first check running). */
  | 'checking'
  /** Every checkable source answered: nothing waits. */
  | 'none'
  /** Edits wait (or files only known after the fetch). */
  | 'pending'
  /** A fetch of this admin runs. */
  | 'running'
  /** A sync runs elsewhere (CLI, another admin process). */
  | 'busy'
  /** The last check failed for every checkable source (or the request failed): older data, if any, is shown. */
  | 'unreachable'
  /** A source refused access. */
  | 'access'
  /** No source can be checked (local folder, CLI push, a plugin without revisions). */
  | 'unsupported';

export interface Step1 {
  state: Step1State;
  /** Waiting files (changed, new, removed, unknown); null when not known. */
  total: number | null;
  /** Pages already fetched from the sources but not in the preview yet (the release view's `waiting`). */
  fetched: number;
  /** Pages of the preview whose data (a file in Media, a collection) changed since, and that wait for nothing else. */
  dataUpdated: number;
  /** Every page waiting: `total` (0 when not known), `fetched` and `dataUpdated`. */
  waiting: number;
  counts: { changed: number; new: number; removed: number; unknown: number };
  /** How many of the waiting files are tables that collections read, not pages. */
  tables: number;
  /** Every waiting file of every source, latest edit first. */
  files: Array<PendingChange & { source: string }>;
  /** Sources that answered with a problem or cannot be checked (one line each). */
  notes: Array<{
    source: string;
    kind: NoteKind;
    code: string | null;
    reason: string | null;
    retryAfterMs: number | null;
  }>;
  /** The CLI fetched a newer snapshot than the preview's (SNAPSHOT_CHANGED, no fetch running). */
  fetchedElsewhere: boolean;
  button: { label: string; kind: 'take' | 'rebuild'; primary: boolean; disabled: boolean; reason: string | null };
}

export interface StripInput {
  sources: readonly SourceView[];
  pending: PendingView | null;
  /** The last pending request failed (the previous answer, if any, stays shown). */
  pendingError: string | null;
  view: View | null;
  runningPreview: Job | null;
  runningPublish: Job | null;
  /** The site cannot be used (problem, not initialized): every action disabled. */
  unusable: boolean;
  /** The release view could not be read: actions disabled until it is (read.error). */
  readFailed: boolean;
}

/** The blocked reasons of the release view that ask for a new preview. */
export const rebuildReasons = (view: View | null): BlockedReason[] => (view?.blocked ?? []).filter((b) => REBUILD.has(b.code));

/** How many pages wait only for newer data: a page with an edit in its source is counted there. */
function dataUpdatedOnly(view: View | null, pending: PendingView | null): number {
  const edited = pendingByPage(pending);
  return (view?.dataUpdated ?? []).filter((id) => !edited.has(id)).length;
}

export function step1(input: StripInput): Step1 {
  const { pending, view } = input;
  const label = sourceLabel(input.sources.filter((s) => s.mode !== 'working-folder'));
  const enabled = new Set(input.sources.filter((s) => s.enabled).map((s) => s.id));
  const answers: SourcePendingView[] = (pending?.sources ?? []).filter((s) => enabled.has(s.source) || enabled.size === 0);
  const counts = { changed: 0, new: 0, removed: 0, unknown: 0 };
  const files: Step1['files'] = [];
  const notes: Step1['notes'] = [];
  for (const answer of answers) {
    if (answer.status === 'ok') {
      counts.changed += answer.counts.changed;
      counts.new += answer.counts.new;
      counts.removed += answer.counts.removed;
      counts.unknown += answer.counts.unknown;
      for (const change of answer.changes) files.push({ ...change, source: answer.source });
    } else {
      const kind = noteKind(answer);
      notes.push({ source: answer.source, kind, code: answer.code, reason: answer.reason, retryAfterMs: answer.retryAfterMs });
    }
  }
  files.sort((a, b) => ((b.modifiedAt ?? '') < (a.modifiedAt ?? '') ? -1 : (b.modifiedAt ?? '') > (a.modifiedAt ?? '') ? 1 : a.path < b.path ? -1 : 1));
  const ok = answers.filter((a) => a.status === 'ok').length;
  const total = pending && ok > 0 ? counts.changed + counts.new + counts.removed + counts.unknown : null;
  const busyElsewhere = !input.runningPreview && (notes.some((n) => n.kind === 'busy') || input.sources.some((s) => s.enabled && s.latestAttempt?.status === 'running'));
  const fetched = view?.waiting?.pages ?? 0;
  const dataUpdated = dataUpdatedOnly(view, pending);
  const waiting = (total ?? 0) + fetched + dataUpdated;
  let state: Step1State;
  if (input.runningPreview) state = 'running';
  else if (busyElsewhere) state = 'busy';
  else if (waiting > 0) state = 'pending';
  else if (!pending && !input.pendingError) state = 'checking';
  else if (notes.some((n) => n.kind === 'access')) state = 'access';
  else if (input.pendingError || (ok === 0 && notes.some((n) => n.kind === 'unreachable'))) state = 'unreachable';
  else if (ok === 0 && answers.length > 0 && notes.every((n) => n.kind === 'unsupported')) state = 'unsupported';
  else state = 'none';

  const rebuild = rebuildReasons(view);
  const fetchedElsewhere = !input.runningPreview && rebuild.some((b) => b.code === 'SNAPSHOT_CHANGED');
  const button = step1Button({ input, state, waiting, rebuild: rebuild.length > 0, notes, label });
  const tables = files.filter((file) => file.table).length;
  return { state, total, fetched, dataUpdated, waiting, counts, tables, files, notes, fetchedElsewhere, button };
}

/** Why no preview can be started now (null: it can). */
function previewBlockedBy(input: StripInput): string | null {
  if (input.unusable) return 'This site cannot prepare a preview now.';
  if (input.readFailed) return 'The site state could not be read.';
  if (input.runningPublish) return 'A publication is in progress.';
  // A source waiting for its first push has nothing to fetch: the preview would only fail on it.
  if (waitingForPush(input.sources).length > 0) return NOTHING_SENT_REASON;
  return null;
}

const UPDATE = 'Update preview';

/** «Update preview (N)» with the pages waiting, or «Build first preview» while there is no preview. */
function updateLabel(view: View | null, waiting: number): string {
  if (!view?.preview) return 'Build first preview';
  return waiting > 0 ? `${UPDATE} (${waiting})` : UPDATE;
}

interface ButtonInput {
  input: StripInput;
  state: Step1State;
  waiting: number;
  rebuild: boolean;
  notes: Step1['notes'];
  label: { short: string };
}

/** Card 1's one action: «Update preview» (the one verb), with the count of waiting pages when known. */
function step1Button({ input, state, waiting, rebuild, notes, label }: ButtonInput): Step1['button'] {
  const reason = previewBlockedBy(input);
  const counted = updateLabel(input.view, waiting);
  const take = (primary: boolean, disabled = reason !== null, why = reason): Step1['button'] => ({ label: counted, kind: 'take', primary, disabled, reason: why });
  if (state === 'running') return { label: 'Updating preview…', kind: 'take', primary: true, disabled: true, reason: 'The preview is being prepared.' };
  if (state === 'busy') return take(false, true, 'Already being fetched (CLI or another tab)…');
  if (rebuild) return { ...take(true), kind: 'rebuild' };
  if (waiting > 0) return take(true);
  // A source that cannot be checked (a local folder, CLI push) may hold edits nobody can count: the update stays allowed.
  const uncounted = notes.some((n) => n.kind === 'unsupported' && n.code !== 'DISABLED');
  if (state === 'none' && !uncounted) return take(false, true, reason ?? `No new edits in ${label.short}`);
  // Not known (checking, unreachable, access, unsupported): the update is allowed; it reads and reports itself.
  return take(false);
}

// ---- card 1's rows of a site with several sources: one per source, each with its own state

export type SourceRowState = 'pending' | 'none' | 'checking' | NoteKind;

export interface SourceRow {
  id: string;
  name: string;
  plugin: string;
  mode: SourceView['mode'];
  state: SourceRowState;
  /** «2 changed · 1 new», «no edits», «unreachable»… */
  text: string;
  /** Why an unreachable or refused source failed (its reason or code); null otherwise. */
  detail: string | null;
  /**
   * The source itself answered unreachable or refused access: the row is the card's alert for it.
   * Not when the whole request failed (the card's own error line says so once).
   */
  alert: boolean;
}

type RowSource = Pick<SourceView, 'id' | 'displayName' | 'plugin' | 'mode' | 'enabled'>;
type Counts = SourcePendingView['counts'];

const ROW_TEXT: Record<Exclude<SourceRowState, 'pending' | 'unsupported'>, string> = {
  none: 'no edits',
  checking: 'checking…',
  busy: 'being fetched…',
  unreachable: 'unreachable',
  access: 'access lost',
};

const UNSUPPORTED_TEXT: Readonly<Record<string, string>> = {
  WORKING_FOLDER: "can't be checked (local folder)",
  CLI_PUSH: "can't be checked (CLI push)",
};

/** «2 changed · 1 new · 3 removed» of one source: zero parts left out, files not compared «unchecked». */
export function rowCountText(counts: Counts): string {
  const parts: Array<[number, string]> = [
    [counts.changed, 'changed'],
    [counts.new, 'new'],
    [counts.removed, 'removed'],
    [counts.unknown, 'unchecked'],
  ];
  return parts
    .filter(([n]) => n > 0)
    .map(([n, word]) => `${n} ${word}`)
    .join(' · ');
}

const waiting = (counts: Counts) => counts.changed + counts.new + counts.removed + counts.unknown;

function rowState(answer: SourcePendingView | undefined, requestFailed: boolean): SourceRowState {
  if (!answer) return requestFailed ? 'unreachable' : 'checking';
  if (answer.status !== 'ok') return noteKind(answer);
  return waiting(answer.counts) > 0 ? 'pending' : 'none';
}

function rowText(state: SourceRowState, answer: SourcePendingView | undefined): string {
  if (state === 'pending') return rowCountText(answer?.counts ?? { changed: 0, new: 0, removed: 0, unknown: 0 });
  if (state === 'unsupported') return UNSUPPORTED_TEXT[answer?.code ?? ''] ?? "can't be checked";
  return ROW_TEXT[state];
}

function rowDetail(state: SourceRowState, answer: SourcePendingView | undefined): string | null {
  if (!answer) return null;
  if (state === 'access') return answer.code;
  if (state === 'unreachable') return answer.reason ?? answer.code;
  return null;
}

function sourceRow(source: RowSource, answer: SourcePendingView | undefined, requestFailed: boolean): SourceRow {
  const state = rowState(answer, requestFailed);
  return {
    id: source.id,
    name: source.displayName,
    plugin: source.plugin,
    mode: source.mode,
    state,
    text: rowText(state, answer),
    detail: rowDetail(state, answer),
    alert: answer !== undefined && (state === 'access' || state === 'unreachable'),
  };
}

/** One row per enabled source the strip shows, or null when it shows one source (the card stays as it was). */
export function sourceRows(
  sources: readonly RowSource[],
  pending: PendingView | null,
  pendingError: string | null,
): SourceRow[] | null {
  const shown = sources.filter((s) => s.enabled);
  if (shown.length < 2) return null;
  const answers = new Map((pending?.sources ?? []).map((a) => [a.source, a]));
  return shown.map((s) => sourceRow(s, answers.get(s.id), pendingError !== null));
}

export interface Step2 {
  state: 'none' | 'ready' | 'outdated' | 'updating';
  /** Pages that differ from live (selectable). */
  differing: number;
  code: 'same' | 'pending' | 'other' | null;
  outdated: string[];
  liveMoved: boolean;
}

export function step2(input: Pick<StripInput, 'view' | 'runningPreview'>): Step2 {
  const { view } = input;
  const preview = view?.preview ?? null;
  const differing = (view?.pages ?? []).filter((p) => p.selectable).length;
  const outdated = rebuildReasons(view)
    .filter((b) => b.code !== 'NO_PREVIEW')
    .map((b) => b.message);
  const code = preview ? (preview.pendingCode ? 'pending' : preview.codeCurrent ? 'same' : 'other') : null;
  const state = input.runningPreview ? 'updating' : !preview ? 'none' : outdated.length ? 'outdated' : 'ready';
  return { state, differing, code, outdated, liveMoved: Boolean(preview?.liveChangedSince) };
}

export interface Step3 {
  state: 'none' | 'live' | 'publishing';
  /** Pages live now (null: not known). */
  livePages: number | null;
  cache: 'complete' | 'pending' | 'unknown' | 'no-cache' | 'no-token' | null;
  /** «What goes live: N pages» (null: nothing to publish, or no preview). */
  next: number | null;
}

export function step3(input: Pick<StripInput, 'view' | 'runningPublish'> & { cachePurgeToken?: string; cacheConfigured: boolean }): Step3 {
  const live = input.view?.live ?? null;
  const delivery = live?.delivery ?? null;
  let cache: Step3['cache'] = null;
  if (delivery?.state === 'complete') cache = 'complete';
  else if (delivery?.state === 'pending') cache = 'pending';
  else if (delivery?.state === 'unknown') cache = 'unknown';
  else if (delivery?.state === 'not_required') cache = input.cacheConfigured ? 'no-token' : 'no-cache';
  if (cache === null && input.cacheConfigured && input.cachePurgeToken === 'none') cache = 'no-token';
  const differing = (input.view?.pages ?? []).filter((p) => p.selectable).length;
  const state = input.runningPublish ? 'publishing' : live ? 'live' : 'none';
  return { state, livePages: live?.pages ?? null, cache, next: input.view?.preview && differing > 0 ? differing : null };
}

/** The tone of a step card's state cluster (design 2026-11-16 §3): the overlay and the circle's colour. */
export type StepToneInput =
  | { step: 1; state: Step1State }
  | { step: 2; state: Step2['state']; differing: number }
  | { step: 3; state: Step3['state']; cache: Step3['cache'] };

export function stepTone(input: StepToneInput): Tone {
  if (input.step === 1) {
    const tones: Record<Step1State, Tone> = { checking: 'running', running: 'running', busy: 'running', pending: 'changed', none: 'quiet', unsupported: 'quiet', unreachable: 'warning', access: 'error' };
    return tones[input.state];
  }
  if (input.step === 2) {
    if (input.state === 'none') return 'empty';
    if (input.state === 'updating') return 'running';
    if (input.state === 'outdated') return 'warning';
    return input.differing > 0 ? 'changed' : 'quiet';
  }
  if (input.state === 'none') return 'empty';
  if (input.state === 'publishing') return 'running';
  // no-token / no-cache: live is fine; the missing purge token has its own warning (CacheRefreshWarning).
  return input.cache === 'pending' ? 'waiting' : input.cache === 'unknown' ? 'warning' : 'ok';
}

/** Page ID → its waiting edit (changed, removed or unknown files of an existing page; new files have no page yet). */
export function pendingByPage(pending: PendingView | null): Map<string, PendingChange> {
  const out = new Map<string, PendingChange>();
  for (const source of pending?.sources ?? []) {
    if (source.status !== 'ok') continue;
    for (const change of source.changes) if (change.pageId && !out.has(change.pageId)) out.set(change.pageId, change);
  }
  return out;
}

// ---- self-refresh timing (use-pending.ts, §6)

export const POLL_MS = 60_000;
export const RETURN_AFTER_MS = 30_000;
export const MAX_BACKOFF_MS = 600_000;

/** The delay before the next check: 60 s; after `failures` failed reads 60 s × 2^n (≤ 10 min); never before a rate limit ends. */
export function nextDelay(failures: number, retryAfterMs: number): number {
  const base = failures > 0 ? Math.min(POLL_MS * 2 ** failures, MAX_BACKOFF_MS) : POLL_MS;
  return Math.max(base, retryAfterMs);
}

/** Whether two answers name the same preview, live and selected snapshots. */
export function sameRefs(a: PendingView['refs'] | null, b: PendingView['refs'] | null): boolean {
  if (!a || !b) return a === b;
  const keys = (r: PendingView['refs']) => JSON.stringify([r.preview, r.live, Object.entries(r.selected).sort()]);
  return keys(a) === keys(b);
}

