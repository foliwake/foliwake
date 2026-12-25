// Why a part of an inspection stopped (storage graph inspector). A stop is an outcome, not a failure: the answer
// says what was not done and why.

/** Every reason a section, a phase or the whole build can stop. */
export type StopReason =
  | 'checks'
  | 'records'
  | 'record-bytes'
  | 'graph-size'
  | 'output-size'
  | 'database'
  | 'phase-time'
  | 'time'
  | 'lanes-busy'
  | 'store-failed'
  | 'client-gone';

/** Thrown where a call is refused because its queue, its phase or the build stopped. Carries the reason. */
export class InspectStop extends Error {
  constructor(readonly reason: StopReason) {
    super(`inspection stopped: ${reason}`);
    this.name = 'InspectStop';
  }
}

/** Codes of the errors an inspection answers with instead of a graph. */
export type InspectErrorCode =
  | 'INSPECT_BUSY'
  | 'INSPECT_LIMIT'
  | 'INSPECT_KEY_REFUSED'
  | 'INSPECT_NO_RELEASE'
  | 'INSPECT_RELEASE_UNKNOWN'
  | 'STORE_UNAVAILABLE';

/** An inspection that cannot be answered, or a request it refuses. */
export class InspectError extends Error {
  constructor(
    readonly code: InspectErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'InspectError';
  }
}
