// The site setting `operationDetails`: how long an old operation keeps its long lists (rule.ts).
//
//   "operationDetails": { "keepDays": 90 }
//
// What it says is not enough to remove anything: a person has to approve it for the site (records.ts).
import {
  FOREVER,
  type InForce,
  MAX_KEEP_DAYS,
  MIN_KEEP_DAYS,
  isKeepDays,
} from '../../sources/snapshot-retention.js';

export const DEFAULT_KEEP_DAYS = 90;

/** Whole days, or `forever`: no list is ever removed. */
export type KeepDays = number | typeof FOREVER;

/** The setting as written; what is absent has its default. */
export interface OperationDetailSetting {
  keepDays?: KeepDays;
}

/** The problems of a site entry's `operationDetails` (none when absent). */
export function operationDetailProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return ['"operationDetails" must be an object, e.g. {"keepDays": 90}'];
  }
  const { keepDays, ...unknown } = value as Record<string, unknown>;
  const problems = Object.keys(unknown).map((key) => `unknown key "operationDetails.${key}"`);
  if (keepDays !== undefined && !isKeepDays(keepDays)) {
    const range = `a whole number from ${MIN_KEEP_DAYS} to ${MAX_KEEP_DAYS}, or "${FOREVER}"`;
    problems.push(`"operationDetails.keepDays" must be ${range}`);
  }
  return problems;
}

export const keepDaysInForce = ({ keepDays }: OperationDetailSetting = {}): InForce<KeepDays> =>
  keepDays === undefined ? { value: DEFAULT_KEEP_DAYS, from: 'default' } : { value: keepDays, from: 'site' };

/** For the arithmetic of the rule. */
export const daysOf = (keepDays: KeepDays): number => (keepDays === FOREVER ? Number.POSITIVE_INFINITY : keepDays);
