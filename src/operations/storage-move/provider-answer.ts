// What a storage check keeps of a provider's failed answer: the HTTP status and an S3 error code from a
// fixed list of known codes. Nothing else of the answer is kept, not even in the server's log: a provider
// (or something posing as one) can echo the request's key into its error code, its text or its headers.
import { StoreError } from '../../store/index.js';

/** S3 error codes (AWS, R2 and compatible services) a check may pass on; any other code becomes null. */
const KNOWN_CODES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'AccountProblem',
  'AllAccessDisabled',
  'AuthorizationHeaderMalformed',
  'BadDigest',
  'BucketAlreadyExists',
  'BucketAlreadyOwnedByYou',
  'BucketNotEmpty',
  'ConditionalRequestConflict',
  'EntityTooLarge',
  'ExpiredToken',
  'IncompleteBody',
  'InternalError',
  'InvalidAccessKeyId',
  'InvalidArgument',
  'InvalidBucketName',
  'InvalidBucketState',
  'InvalidDigest',
  'InvalidObjectState',
  'InvalidRequest',
  'InvalidToken',
  'MalformedXML',
  'MethodNotAllowed',
  'MissingContentLength',
  'NoSuchBucket',
  'NoSuchKey',
  'NotImplemented',
  'NotSignedUp',
  'OperationAborted',
  'PermanentRedirect',
  'PreconditionFailed',
  'QuotaExceeded',
  'RequestTimeTooSkewed',
  'RequestTimeout',
  'ServiceUnavailable',
  'SignatureDoesNotMatch',
  'SlowDown',
  'TemporaryRedirect',
  'TooManyBuckets',
  'UnauthorizedAccess',
  'XAmzContentSHA256Mismatch',
]);

export interface ProviderAnswer {
  status: number;
  code: string | null;
}

const S3_CODE = /HTTP \d{3} ([A-Za-z0-9.]{1,64})(?=\s|$)/;
const LIST_STATUS = /failed with (\d{3})/;

function statusOf(error: unknown, message: string): number | null {
  const raw = (error as { status?: unknown } | null)?.status;
  const status = typeof raw === 'number' ? raw : Number(LIST_STATUS.exec(message)?.[1] ?? Number.NaN);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

/** A code from the known list, else null. */
export function knownCode(code: string | null | undefined): string | null {
  return code && KNOWN_CODES.has(code) ? code : null;
}

/** The provider's HTTP status and known S3 error code of a failed request, when the error says them. */
export function providerOf(error: unknown): ProviderAnswer | undefined {
  const message = error instanceof Error ? error.message : '';
  const status = statusOf(error, message);
  if (status === null) return undefined;
  return { status, code: knownCode(S3_CODE.exec(message)?.[1]) };
}

/** One fixed line for the server's log: the step, the kind of failure, its status and known code. */
export function diagnosticOf(step: string, error: unknown): string {
  const kind = error instanceof StoreError ? error.kind : error instanceof Error ? error.name : 'failure';
  const provider = providerOf(error);
  const answer = provider ? ` HTTP ${provider.status}${provider.code ? ` ${provider.code}` : ''}` : '';
  return `${step}: ${kind}${answer}`;
}

const HIDDEN = '<hidden>';

/** The text with each of these values (the resolved key ID and secret) hidden: a last guard. */
export function withoutValues(text: string, values: ReadonlyArray<string | null | undefined>): string {
  const hidden = values.filter((value): value is string => Boolean(value)).sort((a, b) => b.length - a.length);
  return hidden.reduce((out, value) => out.split(value).join(HIDDEN), text);
}
