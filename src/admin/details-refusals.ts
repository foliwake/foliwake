// Why a decision about the lists of old operations was not taken, in words for the owner. "Nothing was done" stands
// only where that is certain.
import type { DecisionResult } from '../operations/detail-removal/decide.js';
import type { Blocker } from '../operations/detail-removal/rule.js';
import { ApiError } from './errors.js';

const refused = (code: string, message: string): ApiError => new ApiError(409, `OPERATION_DETAILS_${code}`, message);

const changed = (): ApiError =>
  refused('CHANGED', 'Something changed since these numbers were shown. Nothing was done.');

export const decisionRuns = (): ApiError =>
  refused('BUSY', 'A decision about this site is being carried out. Try again when it has ended.');

const notAllowed = (): ApiError => {
  const message = 'This account may not decide about the installation any more. Nothing was done.';
  return new ApiError(403, 'OPERATION_DETAILS_NOT_ALLOWED', message);
};

/** The numbers were shown too long ago, or the site has another folder or storage by now. */
export const numbersOld = (): ApiError => refused('CHANGED', 'These numbers are not valid any more. Nothing was done.');

/** Neither the database nor this process can tell. */
export function unknownOutcome(): ApiError {
  const message =
    'It is not known whether this decision was carried out. Look at the setting line, or read the numbers again.';
  return refused('UNKNOWN', message);
}

export const isUnknown = ({ code }: ApiError): boolean => code === 'OPERATION_DETAILS_UNKNOWN';

export const siteGone = (): ApiError => new ApiError(404, 'SITE_NOT_FOUND', 'This site is not configured any more.');

export function blockedBy(blocker: Blocker | null): ApiError {
  const { operation, detail } = blocker ?? { operation: null, detail: 'something is unfinished' };
  const what = operation === null ? detail : `operation ${operation}: ${detail}`;
  return refused('BLOCKED', `Nothing can be done now: ${what}.`);
}

/** Why nothing was approved, by the answer of the process; null: it was. */
export function refusalOf(result: DecisionResult): ApiError | null {
  if (result.state === 'changed') return changed();
  if (result.state === 'blocked') return blockedBy(result.blocker);
  const { approved, ended, reason } = result.cleaning;
  if (approved !== null) return null;
  if (ended === 'not-allowed') return notAllowed();
  if (ended === 'setting-changed' || ended === 'approval-changed') return changed();
  return refused('REFUSED', `Nothing was done: ${reason ?? ended}.`);
}

/** The process ended without an answer, and whether it had written the approval may not be known. */
export function noAnswer(mayHaveApproved: boolean, isStopping: boolean): ApiError {
  if (mayHaveApproved) return unknownOutcome();
  if (isStopping) return refused('STOPPED', 'The server stops. Nothing was done.');
  const message = 'Unexpected server error; see the admin process output. Nothing was done.';
  return new ApiError(500, 'INTERNAL', message);
}
