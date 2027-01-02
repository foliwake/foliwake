// History › Activity as one list: the operations core records for the site (also those started with the
// CLI, code deploys and changes to live) and the jobs of this admin (fetching sources, preview updates and
// publications), newest first, grouped by day. Each row says what happened in a few words; a row that made
// a version links to it; a failure says what, where and the fix, and is marked fixed once a later run of the
// same kind succeeded. Pure (no React): test/admin-ui/activity-rows.test.js runs it in node.
import type { CoreOperation } from '../../api/core';
import type { Job, Trace } from '../../api/types';
import { isStopped } from '../../operation-state';
import { isCommitUnknown } from '../../publication-state';
import { type RecoveryTarget, commitOfJob } from '../../recovery/target';
import { dayLabel } from '../history/version-text';

/**
 * `unknown`: it ended without knowing what came of it; `stopped`: its claim ran out; `unanswered`: the commit of a
 * job got no answer, which stays true when recovery finds out what came of it.
 */
export type RowState = 'running' | 'done' | 'failed' | 'cancelled' | 'unknown' | 'stopped' | 'unanswered';

export interface ActivityStep {
  name: string;
  state: string;
}

export interface ActivityFailure {
  /** What went wrong, without its machine code. */
  what: string;
  /** Where: the file, the page or the step it stopped at (null: not known). */
  where: string | null;
  fix: string;
  code: string | null;
}

export interface ActivityRow {
  /** `op:<id>` or `job:<id>`. */
  key: string;
  source: 'operation' | 'job';
  id: string;
  kind: string;
  at: string;
  title: string;
  detail: string | null;
  /** The site's code (process cyan). */
  code: boolean;
  state: RowState;
  stage: string | null;
  steps: ActivityStep[];
  version: { generation: number; release: string } | null;
  failure: ActivityFailure | null;
  /** When a later run of the same kind succeeded (a failure that is already fixed). */
  fixedAt: string | null;
  trace: Trace | null;
  cancellable: boolean;
  /** What «Finish it» finishes here; `null`: nothing of this row can be recovered. */
  recovery: RecoveryTarget | null;
  /** It stopped halfway, and is not finished yet. */
  unfinished: boolean;
}

export interface ActivityDay {
  label: string;
  rows: ActivityRow[];
}

const TITLES: Readonly<Record<string, string>> = {
  sync: 'Updated a source',
  preview: 'Updated the preview',
  publish: 'Published',
  unpublish: 'Took pages off',
  withdraw: 'Changed the withdrawn versions',
  unpreview: 'Removed pages from the preview',
  rollback: 'Made an earlier version live again',
  create: 'Created the site',
  'code.prepare': 'Prepared code',
  'code.release': 'Released code',
  'code.rollback': 'Rolled the code back',
  'code.deploy': 'Deployed code',
  'branches.update': 'Updated a branch preview',
  'branches.remove': 'Removed a branch preview',
  'branches.bootstrap': 'Prepared branch previews',
  'site.reset-storage': 'Reset the storage',
};

const FAILED_TITLES: Readonly<Record<string, string>> = {
  sync: 'Source update failed',
  preview: 'Preview failed',
  publish: 'Publication failed',
  rollback: 'Making a version live failed',
  'code.deploy': 'Code deploy failed',
  'code.release': 'Code release failed',
};

/** What stopped halfway: named as what it was to do, not as done. */
const UNFINISHED_TITLES: Readonly<Record<string, string>> = {
  sync: 'Source update',
  preview: 'Preview update',
  publish: 'Publication',
  unpublish: 'Taking pages off live',
  withdraw: 'Changing the withdrawn versions',
  unpreview: 'Removing pages from the preview',
  rollback: 'Making an earlier version live again',
  create: 'Creating the site',
  'code.prepare': 'Preparing code',
  'code.release': 'Code release',
  'code.rollback': 'Rolling the code back',
  'code.deploy': 'Code deploy',
  'branches.update': 'Updating a branch preview',
  'branches.remove': 'Removing a branch preview',
  'branches.bootstrap': 'Preparing branch previews',
  'site.reset-storage': 'Resetting the storage',
};

const FIXES: Readonly<Record<string, string>> = {
  SOURCE_RATE_LIMITED: 'Add a token to the source on Sources, or update again later.',
  SOURCE_UNAUTHORIZED: 'Check the source’s credentials on Sources.',
  SOURCE_FORBIDDEN: 'Give the source’s account read access, then update again.',
  SOURCE_UNAVAILABLE: 'Update again later.',
  PUBLISH_SUPERSEDED: 'Look at the current state on Pages and publish again.',
  PUBLISH_PREVIEW_CHANGED: 'Review the new preview on Pages, then publish again.',
};

const DEFAULT_FIX = 'Try again. If it fails again, send the details below to whoever runs this server.';

const isCodeKind = (kind: string) => kind.startsWith('code.');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** An engine message without its machine code (`CODE: message`, `(CODE)`). */
export function plainMessage(text: string): string {
  return text
    .replace(/^[A-Z][A-Z0-9_]{3,}:\s*/, '')
    .replace(/\s*\([A-Z][A-Z0-9_]{3,}\)/g, '')
    .trim();
}

function titleOf(kind: string, state: RowState): string {
  if (state === 'stopped' || state === 'unknown' || state === 'unanswered')
    return UNFINISHED_TITLES[kind] ?? TITLES[kind] ?? kind;
  if (state === 'failed') return FAILED_TITLES[kind] ?? `${TITLES[kind] ?? kind}: failed`;
  return TITLES[kind] ?? kind;
}

const OPERATION_STATE: Record<CoreOperation['state'], RowState> = {
  queued: 'running',
  running: 'running',
  succeeded: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  unknown: 'unknown',
};

function versionOf(result: { siteRelease: string | null; generation: number | null } | null | undefined) {
  if (!result?.siteRelease || typeof result.generation !== 'number') return null;
  return { generation: result.generation, release: result.siteRelease };
}

function failedStep(steps: readonly ActivityStep[]): string | null {
  const step = steps.find((s) => s.state === 'failed');
  return step ? `At the step “${step.name}”.` : null;
}

function operationFailure(operation: CoreOperation, steps: ActivityStep[]): ActivityFailure {
  const code = operation.error?.code ?? null;
  const what = plainMessage(operation.error?.message ?? 'It stopped without a message.');
  return { what, where: failedStep(steps), fix: (code && FIXES[code]) || DEFAULT_FIX, code };
}

/** "3 Mar 2027": the year too, for an old operation. */
const dateOf = (iso: string): string =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** One recorded operation as a row. */
export function operationRow(operation: CoreOperation): ActivityRow {
  const state = operation.abandoned ? 'stopped' : OPERATION_STATE[operation.state];
  const steps = (operation.steps ?? []).map((s) => ({ name: s.name, state: s.state }));
  return {
    key: `op:${operation.id}`,
    source: 'operation',
    id: operation.id,
    kind: operation.kind,
    at: operation.startedAt,
    title: titleOf(operation.kind, state),
    detail: operation.detailsRemovedAt ? `details removed on ${dateOf(operation.detailsRemovedAt)}` : null,
    code: isCodeKind(operation.kind),
    state,
    stage: state === 'running' ? (operation.stage ?? null) : null,
    steps,
    version: state === 'done' ? versionOf(operation.result) : null,
    failure: state === 'failed' ? operationFailure(operation, steps) : null,
    fixedAt: null,
    trace: operation.trace ?? null,
    cancellable: false,
    recovery: { kind: 'operation', id: operation.id },
    unfinished: isStopped(operation),
  };
}

const JOB_STATE: Record<Job['state'], RowState> = {
  running: 'running',
  succeeded: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
};

function jobDetail(job: Job, sourceName: (id: string) => string): string | null {
  if (job.kind === 'sync') return job.sources.map(sourceName).join(', ') || null;
  if (job.kind === 'publish' && job.pages?.length) return plural(job.pages.length, 'page');
  if (job.kind === 'preview' && job.pages?.length) return `only ${plural(job.pages.length, 'page')}`;
  return null;
}

function jobWhere(job: Job, steps: ActivityStep[]): string | null {
  const problem = job.problems?.find((p) => p.file || p.page);
  if (problem?.file) return problem.file;
  if (problem?.page?.path) return problem.page.path;
  return failedStep(steps);
}

function jobFailure(job: Job, steps: ActivityStep[]): ActivityFailure {
  const problem = job.problems?.[0];
  const what = plainMessage(problem?.message ?? job.message);
  const fix = problem?.hint ?? ((job.code && FIXES[job.code]) || DEFAULT_FIX);
  return { what, where: jobWhere(job, steps), fix, code: job.code };
}

/** One job of this admin as a row. */
export function jobRow(job: Job, sourceName: (id: string) => string = (id) => id): ActivityRow {
  const unknown = isCommitUnknown(job);
  const state = unknown ? 'unanswered' : JOB_STATE[job.state];
  const steps = job.steps.map((s) => ({ name: s.source ? `${s.kind} ${s.source}` : s.kind, state: s.state }));
  return {
    key: `job:${job.id}`,
    source: 'job',
    id: job.id,
    kind: job.kind,
    at: job.startedAt,
    title: titleOf(job.kind, state),
    detail: jobDetail(job, sourceName),
    code: false,
    state,
    stage: state === 'running' ? job.stage : null,
    steps,
    version: state === 'done' ? versionOf(job.result) : null,
    failure: state === 'failed' ? jobFailure(job, steps) : null,
    fixedAt: null,
    trace: job.trace ?? null,
    cancellable: job.cancellable && state === 'running',
    recovery: unknown ? commitOfJob(job) : null,
    unfinished: unknown,
  };
}

const newestFirst = (a: ActivityRow, b: ActivityRow) => Date.parse(b.at) - Date.parse(a.at);

/** Marks each failure fixed when a later row of the same kind is done (rows newest first). */
function markFixed(rows: ActivityRow[]): ActivityRow[] {
  return rows.map((row, index) => {
    if (row.state !== 'failed') return row;
    const later = rows
      .slice(0, index)
      .reverse()
      .find((r) => r.kind === row.kind && r.state === 'done');
    return later ? { ...row, fixedAt: later.at } : row;
  });
}

/** Every row, newest first, grouped by day («Today», «Yesterday», «3 Dec»). */
export function activityDays(rows: readonly ActivityRow[], now: Date = new Date()): ActivityDay[] {
  const sorted = markFixed([...rows].sort(newestFirst));
  const days: ActivityDay[] = [];
  for (const row of sorted) {
    const day = dayLabel(row.at, now);
    const label = `${day[0]?.toUpperCase() ?? ''}${day.slice(1)}`;
    const last = days.at(-1);
    if (last?.label === label) last.rows.push(row);
    else days.push({ label, rows: [row] });
  }
  return days;
}
