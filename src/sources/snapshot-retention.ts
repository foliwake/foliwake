// The site setting `snapshots`: how long source snapshots stay on the server (snapshot-gc.ts).
//
//   "snapshots": { "keepDays": 30, "keepLast": 3 }
//
// `keepDays` has a floor of a week because of running readers. Each opens the snapshot that is selected when it
// starts, and a snapshot counts as used until another one is selected in its place. So it stays for at least a week
// from then on, however many syncs follow: longer than a sync or a preview runs, also when the clock of the server
// jumps by a day. That is why the readers register nothing.

export const DEFAULT_KEEP_DAYS = 30;
export const DEFAULT_KEEP_LAST = 3;
export const MIN_KEEP_DAYS = 7;
export const MAX_KEEP_DAYS = 3650;
export const MAX_KEEP_LAST = 1000;
/** `keepDays`: nothing is ever removed. */
export const FOREVER = 'forever';

/** The setting as written; what is absent has its default. */
export interface SnapshotSetting {
  keepDays?: number | typeof FOREVER;
  keepLast?: number;
}

/** A value in force, and whether the site sets it. */
export interface InForce<T> {
  value: T;
  from: 'site' | 'default';
}

export interface SnapshotRetention {
  keepDays: InForce<number | typeof FOREVER>;
  keepLast: InForce<number>;
}

const isWithin = (value: unknown, min: number, max: number): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/** Days within the bounds, or `forever`: also for the other setting with such days (operation details). */
export const isKeepDays = (value: unknown): value is number | typeof FOREVER =>
  value === FOREVER || isWithin(value, MIN_KEEP_DAYS, MAX_KEEP_DAYS);

/** The problems of a site entry's `snapshots` (none when absent). */
export function snapshotSettingProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return ['"snapshots" must be an object, e.g. {"keepDays": 30, "keepLast": 3}'];
  }
  const { keepDays, keepLast, ...unknown } = value as Record<string, unknown>;
  const problems = Object.keys(unknown).map((key) => `unknown key "snapshots.${key}"`);
  if (keepDays !== undefined && !isKeepDays(keepDays)) {
    problems.push(
      `"snapshots.keepDays" must be a whole number from ${MIN_KEEP_DAYS} to ${MAX_KEEP_DAYS}, or "${FOREVER}"`,
    );
  }
  if (keepLast !== undefined && !isWithin(keepLast, 1, MAX_KEEP_LAST)) {
    problems.push(`"snapshots.keepLast" must be a whole number from 1 to ${MAX_KEEP_LAST}`);
  }
  return problems;
}

const inForce = <T>(value: T | undefined, fallback: T): InForce<T> =>
  value === undefined ? { value: fallback, from: 'default' } : { value, from: 'site' };

export function retentionOf({ keepDays, keepLast }: SnapshotSetting = {}): SnapshotRetention {
  return {
    keepDays: inForce<number | typeof FOREVER>(keepDays, DEFAULT_KEEP_DAYS),
    keepLast: inForce(keepLast, DEFAULT_KEEP_LAST),
  };
}
