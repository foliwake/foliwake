// Store failures that are not ordinary outcomes (exists / precondition failed / missing).
//
// kind:
//   'ambiguous'   the request may or may not have been applied (timeout, reset after
//                 sending, 5xx on a write). Callers must resolve before retrying a CAS.
//   'unavailable' the request was certainly not applied (connection refused, failure
//                 before sending, 5xx on a read).
//   'unsupported' the store violated a required capability (e.g. ignored a conditional header).
//   'integrity'   an immutable key holds different bytes than expected.
//   'missing_bucket' the configured bucket does not exist (only `init` creates it).
export type StoreErrorKind = 'ambiguous' | 'unavailable' | 'unsupported' | 'integrity' | 'missing_bucket';

export class StoreError extends Error {
  readonly kind: StoreErrorKind;
  readonly status: number | null;

  constructor(
    kind: StoreErrorKind,
    message: string,
    { cause, status }: { cause?: unknown; status?: number | null | undefined } = {},
  ) {
    super(message, { cause });
    this.name = 'StoreError';
    this.kind = kind;
    this.status = status ?? null;
  }
}

/**
 * A multipart upload the store no longer has (completed or aborted already, or removed by a bucket lifecycle rule):
 * nothing of this request was applied, and none of its parts will be.
 */
export class MultipartUploadGone extends StoreError {
  constructor(message: string, { status }: { status?: number | null } = {}) {
    super('unavailable', message, { status });
    this.name = 'MultipartUploadGone';
  }
}
