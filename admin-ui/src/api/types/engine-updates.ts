// API types: newer releases of the engine. Re-exported by ../types.ts.

/** Whether and when the server looked for a newer engine; `none`: this process never does. */
export type EngineCheckState =
  | { state: 'none' }
  | { state: 'off' }
  | { state: 'waiting' }
  | { state: 'checked'; at: string }
  /** `isOutdated`: for so long that nothing can be said of newer engines any more. */
  | { state: 'failed'; since: string; isOutdated: boolean };

export interface EngineRelease {
  number: string;
  /** `2027-01-12` */
  date: string;
  /** The address of its notes on GitHub. */
  notes: string;
}

/** What fits the image that the server follows (src/engine-updates/notice.ts). */
export type EngineAdvice =
  | { kind: 'update'; command: string }
  | { kind: 'line'; line: string; command: string; newest: { number: string; hasSecurity: boolean } | null }
  | { kind: 'main' }
  | { kind: 'pinned'; to: string }
  | { kind: 'unknown' };

export interface EngineNotice {
  newest: EngineRelease;
  breaking: 'yes' | 'no' | 'unknown';
  /** The newest security release, when the running engine does not contain it. */
  security: EngineRelease | null;
  advice: EngineAdvice;
}

/** `GET /api/engine-updates`: for accounts with authority over the installation. */
export interface EngineUpdatesView {
  check: EngineCheckState;
  /** `asOf`: when the list of releases it rests on was last confirmed. */
  notice: (EngineNotice & { asOf: string }) | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Whether an answer has the parts that the screen reads first; a proxy may have answered instead of the server. */
export function isEngineUpdatesView(value: unknown): value is EngineUpdatesView {
  if (!isObject(value) || !isObject(value.check) || typeof value.check.state !== 'string') return false;
  const { notice } = value;
  return notice === null || (isObject(notice) && isObject(notice.newest) && isObject(notice.advice));
}
