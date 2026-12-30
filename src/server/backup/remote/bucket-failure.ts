// What went wrong with the bucket, in fixed words. The store's own words name addresses and what a service answered;
// only the status and the code of S3 are passed on, and a code only when it looks like one.
import { InvalidListing } from '../../../store/bucket-admin.js';
import { StoreError } from '../../../store/errors.js';
import { DataBackupError } from '../data-files.js';

interface Refusal {
  status: number | null;
  code: string | null;
}

/** As the store tells a refusal, and as a listing does. */
const ANSWER = /\b(?:HTTP|failed with) (\d{3})(?: ([A-Za-z]{1,60})\b)?/;

export function refusalOf(error: unknown): Refusal {
  const [, status, code] = ANSWER.exec(error instanceof Error ? error.message : '') ?? [];
  const known = error instanceof StoreError ? error.status : null;
  return { status: known ?? (status ? Number(status) : null), code: code ?? null };
}

const WRONG_KEY = new Set(['InvalidAccessKeyId', 'SignatureDoesNotMatch', 'AuthorizationHeaderMalformed']);

/** Whether the service refused because of this key's rights, not because of the request. */
export const isForbidden = (error: unknown): boolean => {
  const { status, code } = refusalOf(error);
  return status === 403 && !WRONG_KEY.has(code ?? '') && code !== 'RequestTimeTooSkewed';
};

function reasonOf(error: unknown): string {
  if (error instanceof InvalidListing) return 'the service gave an answer that is no valid list';
  const { status, code } = refusalOf(error);
  if (code === 'RequestTimeTooSkewed') return "the clock of this computer is wrong, by the service's own";
  if (code !== null && WRONG_KEY.has(code))
    return 'the service does not take the key: its id, its secret or the region';
  if (status === 401 || status === 403) return 'the key is wrong, or has no right to do this';
  if (code === 'NoSuchBucket') return 'there is no such bucket at this address';
  if (status === 501 || status === 405 || (error instanceof StoreError && error.kind === 'unsupported')) {
    return 'the service cannot do this';
  }
  return status === null ? 'the service cannot be reached, or the connection broke' : 'the service refused it';
}

/** A failure of the one who takes what the bucket sends (a full disk, a wrong private key): not one of the bucket. */
export class TakerFailed extends Error {
  constructor(readonly reason: unknown) {
    super('what the bucket sent could not be taken');
  }
}

/** The error to tell, for `doing` ("The copy could not be uploaded"). One that is told already stays as it is. */
export function bucketFailure(doing: string, error: unknown): Error {
  if (error instanceof DataBackupError || error instanceof TakerFailed) return error;
  const { status, code } = refusalOf(error);
  const answer = status === null ? '' : ` (HTTP ${status}${code ? ` ${code}` : ''})`;
  return new DataBackupError(`${doing}: ${reasonOf(error)}${answer}.`);
}

/** Runs one step of work with the bucket, and tells its failure. */
export async function telling<T>(doing: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw bucketFailure(doing, error);
  }
}

const TEMPORARY_STATUS = new Set([408, 429]);

/** Whether the same request may do better a little later: a broken connection, a service that is overloaded. */
export function isTemporary(error: unknown): boolean {
  if (error instanceof DataBackupError || error instanceof TakerFailed) return false;
  if (error instanceof StoreError && !['ambiguous', 'unavailable'].includes(error.kind)) return false;
  const { status, code } = refusalOf(error);
  return status === null || status >= 500 || TEMPORARY_STATUS.has(status) || code === 'RequestTimeout';
}
