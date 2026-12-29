// The preview a removal waits for, in one form: the dashboard makes it as a job of the admin server, and the one a
// closed page or the command line left running may be a job or a recorded operation of core.
import type { CoreOperation } from '../../../api/core';
import type { Job, Problem } from '../../../api/types';
import { UnusableAnswer } from './answers';

export interface PreviewWork {
  id: string;
  /** Where it is read again. */
  from: 'job' | 'operation';
  state: CoreOperation['state'];
  /** It checks the pages, or is already past that; null: it waits, or does not say. */
  step: 'checking' | 'preparing' | null;
  /** The preview release it made. */
  release: string | null;
  error: { code: string; message: string } | null;
  problems: Problem[];
}

function stepOfJob({ progress = [] }: Job): PreviewWork['step'] {
  const last = progress?.at(-1)?.id;
  if (last === 'checking') return 'checking';
  return last === 'preparing' ? 'preparing' : null;
}

export function previewOfJob(job: Job): PreviewWork {
  const { id, state, code, message, problems = [], result } = job;
  return {
    id,
    from: 'job',
    state,
    step: stepOfJob(job),
    release: result?.siteRelease ?? null,
    error: state === 'failed' ? { code: code ?? 'PREVIEW_FAILED', message } : null,
    problems: problems ?? [],
  };
}

export function previewOfOperation({ id, state, stage, result, error }: CoreOperation): PreviewWork {
  return {
    id,
    from: 'operation',
    state,
    step: stage === 'validating' ? 'checking' : null,
    release: result?.siteRelease ?? null,
    error: error ?? null,
    problems: [],
  };
}

export const isUnfinished = ({ state }: Pick<PreviewWork, 'state'>): boolean =>
  state === 'queued' || state === 'running';

const isPreviewOf = (one: unknown, site: string): boolean => {
  const { id, kind, state, site: of } = (one ?? {}) as Partial<Job>;
  return typeof id === 'string' && typeof state === 'string' && kind === 'preview' && of === site;
};

/** The preview that was started; anything else is thrown. */
export function startedIn(answer: unknown, site: string): PreviewWork {
  const job = (answer as { job?: Job } | null | undefined)?.job;
  if (job === undefined || !isPreviewOf(job, site)) throw new UnusableAnswer('The server did not say what it started.');
  return previewOfJob(job);
}

function listIn(answer: unknown): unknown[] {
  const list = (answer as { operations?: unknown } | null | undefined)?.operations;
  if (!Array.isArray(list)) throw new UnusableAnswer('The server’s list of operations cannot be used.');
  return list;
}

/** The previews of the site in a list of jobs. */
export const jobsIn = (answer: unknown, site: string): PreviewWork[] =>
  listIn(answer)
    .filter((one) => isPreviewOf(one, site))
    .map((one) => previewOfJob(one as Job));

/** The previews of the site in a list of recorded operations. */
export const operationsIn = (answer: unknown, site: string): PreviewWork[] =>
  listIn(answer)
    .filter((one) => isPreviewOf(one, site))
    .map((one) => previewOfOperation(one as CoreOperation));
