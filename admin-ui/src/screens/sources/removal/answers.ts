// What the server answers during a removal, checked before anything is shown or done with it: an answer that was cut
// off or contradicts itself is no plan, and never a removal that is done. What follows from a plan is the server's.
import type { RemovePlan } from '../../../api/source-removal-types';

/** The server did answer, but not with anything that can be used. */
export class UnusableAnswer extends Error {
  readonly code = 'ANSWER_UNUSABLE';
}

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isTextOrNull = (value: unknown): boolean => value === null || isText(value);
const isAmount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;
const isListOf = (value: unknown, check: (one: unknown) => boolean): boolean =>
  Array.isArray(value) && value.every(check);

const NEXT: ReadonlySet<unknown> = new Set(['blocked', 'remove', 'preview', 'wait', 'done']);

function isExpect(value: unknown): boolean {
  if (!isObject(value)) return false;
  return isText(value.revision) && isTextOrNull(value.preview) && isListOf(value.repair, isText);
}

const isRetired = (value: unknown): boolean => value === undefined || (isObject(value) && isText(value.at));

const isPages = (value: unknown): boolean =>
  isObject(value) && [value.live, value.previewOnly, value.owned].every(isAmount);

const isFiles = (value: unknown): boolean =>
  isObject(value) && isAmount(value.snapshots) && isAmount(value.bytes) && isTextOrNull(value.removableAfter);

const isPreview = (value: unknown): boolean =>
  value === undefined || (isObject(value) && isTextOrNull(value.problem) && typeof value.checked === 'boolean');

const isPage = (value: unknown): boolean => isObject(value) && isText(value.id) && isText(value.path);

const isRefusal = (value: unknown): boolean =>
  isObject(value) && isText(value.message) && isListOf(value.pages, isPage) && isAmount(value.more);

const isWarning = (value: unknown): boolean => isObject(value) && isText(value.message);

function hasEveryField(answer: Fields): boolean {
  if (!NEXT.has(answer.next) || !isText(answer.plugin) || typeof answer.inSettings !== 'boolean') return false;
  if (!isListOf(answer.credentials, isText)) return false;
  if (!isListOf(answer.refusals, isRefusal) || !isListOf(answer.warnings, isWarning)) return false;
  if (!isExpect(answer.expect) || !isRetired(answer.retired)) return false;
  return isPages(answer.pages) && isFiles(answer.files) && isPreview(answer.preview);
}

/** Only after a preview was compared, with nothing left to write. */
const isCompared = ({ inSettings, preview }: RemovePlan): boolean =>
  !inSettings && preview?.checked === true && preview.problem === null;

const hasNoFiles = ({ files }: RemovePlan): boolean => files.snapshots === 0 && files.bytes === 0;

/** Whether the rest of the plan allows what it says comes next. */
function isPossible(plan: RemovePlan): boolean {
  const { next, refusals, retired, expect, preview } = plan;
  if ((next === 'blocked') !== refusals.length > 0) return false;
  if (next === 'blocked' || next === 'remove') return true;
  if (retired === undefined || expect.repair.length > 0) return false;
  if (next === 'preview') return preview !== undefined;
  return isCompared(plan) && (next === 'wait' || hasNoFiles(plan));
}

/** The plan the server answered for this source; anything else is thrown. */
export function planIn(answer: unknown, asked: { site: string; source: string }): RemovePlan {
  const isAsked = isObject(answer) && answer.site === asked.site && answer.source === asked.source;
  if (isAsked && hasEveryField(answer)) {
    const plan = answer as unknown as RemovePlan;
    if (isPossible(plan)) return plan;
  }
  throw new UnusableAnswer('The server’s answer about the removal cannot be used.');
}
