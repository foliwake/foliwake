// The preview a removal waits for, in one form: its own is an operation of core, and one that is made already may
// also be a job of the admin server («Update preview» on Pages). A list that cannot be read whole says nothing: that
// no preview is being made is never concluded from it.
import type { CoreOperation, OperationDiagnostic } from '../../../api/core';
import type { Job, Problem } from '../../../api/types';
import { isStopped } from '../../../operation-state';
import { UnusableAnswer, ifGiven, isExact, isLikeObject, isListOf, isObject, isOneOf, isText, orNull } from './answers';

export interface PreviewWork {
  id: string;
  /** Where it is read again. */
  from: 'job' | 'operation';
  state: CoreOperation['state'];
  /** Its work seems to have stopped halfway: only a recovery ends it (recovery/). */
  isStopped: boolean;
  /** It checks the pages, or is already past that; null: it waits, or does not say. */
  step: 'checking' | 'preparing' | null;
  /** The preview release it made. */
  release: string | null;
  error: { code: string; message: string } | null;
  problems: Problem[];
}

function stepOfJob({ progress }: Job): PreviewWork['step'] {
  const last = progress?.at(-1)?.id;
  return last === 'checking' || last === 'preparing' ? last : null;
}

function previewOfJob(job: Job): PreviewWork {
  const { id, state, code, message, problems, result } = job;
  return {
    id,
    from: 'job',
    state,
    isStopped: false,
    step: stepOfJob(job),
    release: result?.siteRelease ?? null,
    error: state === 'failed' ? { code: code ?? 'PREVIEW_FAILED', message } : null,
    problems: problems ?? [],
  };
}

function problemOf({ code, severity, file, line, message, fix }: OperationDiagnostic): Problem {
  const about = { source: null, page: null, url: null, details: null, facts: {} };
  return { ...about, code, severity, file, line, message, hint: fix };
}

function previewOfOperation(operation: CoreOperation): PreviewWork {
  const { id, state, stage, result, error } = operation;
  return {
    id,
    from: 'operation',
    state,
    isStopped: isStopped(operation),
    step: stage === 'validating' ? 'checking' : null,
    release: result?.siteRelease ?? null,
    error: error ?? null,
    problems: (result?.diagnostics ?? []).map(problemOf),
  };
}

/** It ended, and is known how. */
export const isOver = ({ state }: Pick<PreviewWork, 'state'>): boolean =>
  state === 'succeeded' || state === 'failed' || state === 'cancelled';

/** It goes on by itself. */
export const isRunning = (preview: PreviewWork): boolean => !isOver(preview) && !preview.isStopped;

const isDiagnostic = isLikeObject({ code: isText, severity: isText, file: isText, message: isText });
const isResult = isLikeObject({ siteRelease: ifGiven(orNull(isExact)), diagnostics: ifGiven(isListOf(isDiagnostic)) });
const isError = isLikeObject({ code: isText, message: isText });

const OPERATION = {
  id: isExact,
  kind: isText,
  state: isOneOf(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'unknown']),
  abandoned: ifGiven((value) => value === true),
};
const JOB = { id: isExact, kind: isText, state: isOneOf(['running', 'succeeded', 'failed', 'cancelled']) };
/** What only a preview is read for. */
const PREVIEW = { kind: isOneOf(['preview']), result: ifGiven(orNull(isResult)), error: ifGiven(orNull(isError)) };

/** The preview that core started, or tells about as `id`; anything else is thrown. */
export function operationIn(answer: unknown, site: string, id?: string): PreviewWork {
  const isAsked = id === undefined ? isExact : isOneOf([id]);
  if (isLikeObject({ ...OPERATION, ...PREVIEW, id: isAsked, site: isOneOf([site]) })(answer)) {
    return previewOfOperation(answer as CoreOperation);
  }
  throw new UnusableAnswer('The server’s answer about the preview cannot be used.');
}

/** The previews in a list, each entry of which has to be one of this site. */
function previewsIn<T extends { kind: string }>(answer: unknown, site: string, form: typeof JOB): T[] {
  const list = isObject(answer) ? answer.operations : null;
  const isUsable = isListOf(isLikeObject({ ...form, site: isOneOf([site]) }))(list);
  const previews = isUsable ? (list as T[]).filter(({ kind }) => kind === 'preview') : null;
  if (previews !== null && previews.every(isLikeObject(PREVIEW))) return previews;
  throw new UnusableAnswer('The server’s list of operations cannot be used.');
}

/** The previews among the jobs of the admin server. */
export const jobsIn = (answer: unknown, site: string): PreviewWork[] =>
  previewsIn<Job>(answer, site, JOB).map(previewOfJob);

/** The previews among the operations core recorded. */
export const operationsIn = (answer: unknown, site: string): PreviewWork[] =>
  previewsIn<CoreOperation>(answer, site, OPERATION).map(previewOfOperation);
