// What the server answers during a removal, read strictly before anything is shown or done with it: an answer that was
// cut off or contradicts itself is a failure, and never a removal that is done. The rules are those of the command
// `foliwake source remove`; what follows from a plan is decided by the server.
import type { RemovePlan } from '../../../api/source-removal-types';

/** The server did answer, but not with anything that can be used. */
export class UnusableAnswer extends Error {
  readonly code = 'ANSWER_UNUSABLE';
}

/** No answer, or one that does not say how the request ended. */
const UNDECIDED: ReadonlySet<string> = new Set(['NETWORK', 'INTERNAL', 'INTERNAL_SERVER_ERROR', 'ANSWER_UNUSABLE']);

export const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? 'ERROR');

export const isUndecided = (error: unknown): boolean => {
  const code = codeOf(error);
  return UNDECIDED.has(code) || code.startsWith('HTTP_5');
};

export type Check = (value: unknown) => boolean;
type Fields = Record<string, unknown>;

/** What moves a cursor, hides text or turns its direction: an id with it is not the one that is read. */
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

export const isObject = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const isText: Check = (value) => typeof value === 'string';
/** What is sent back as it came, and shown too. */
export const isExact: Check = (value) => typeof value === 'string' && value !== '' && !CONTROLS.test(value);
const isAmount: Check = (value) => Number.isSafeInteger(value) && (value as number) >= 0;
const isFlag: Check = (value) => typeof value === 'boolean';
const isMoment: Check = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));

export const isOneOf =
  (words: readonly string[]): Check =>
  (value) =>
    words.includes(value as string);
export const orNull =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);
export const ifGiven =
  (check: Check): Check =>
  (value) =>
    value === undefined || check(value);
export const isListOf =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
export const isLikeObject =
  (checks: Readonly<Record<string, Check>>): Check =>
  (value) =>
    isObject(value) && Object.entries(checks).every(([name, check]) => check(value[name]));

const isPage = isLikeObject({ id: isText, path: isText });
const isRefusal = isLikeObject({ code: isText, message: isText, pages: isListOf(isPage), more: isAmount });

const isPlan = isLikeObject({
  plugin: isText,
  next: isOneOf(['blocked', 'remove', 'preview', 'wait', 'done']),
  expect: isLikeObject({ revision: isExact, preview: orNull(isExact), repair: isListOf(isExact) }),
  retired: ifGiven(isLikeObject({ at: isText, by: isText })),
  inSettings: isFlag,
  pages: isLikeObject({ live: isAmount, previewOnly: isAmount, owned: isAmount }),
  preview: ifGiven(isLikeObject({ release: orNull(isExact), problem: orNull(isText), checked: isFlag })),
  files: isLikeObject({ snapshots: isAmount, bytes: isAmount, removableAfter: orNull(isMoment) }),
  credentials: isListOf(isText),
  refusals: isListOf(isRefusal),
  warnings: isListOf(isLikeObject({ code: isText, message: isText })),
} satisfies Readonly<Record<Exclude<keyof RemovePlan, 'site' | 'source'>, Check>>);

/** Only after a preview was compared, with nothing left to write. */
const isCompared = ({ inSettings, preview }: RemovePlan): boolean =>
  !inSettings && preview?.checked === true && preview.release !== null && preview.problem === null;

const hasNoFiles = ({ files }: RemovePlan): boolean => files.snapshots === 0 && files.bytes === 0;

/** The files wait for the cleanup, or are gone. */
const isOver = (plan: RemovePlan): boolean => isCompared(plan) && (plan.next === 'wait' || hasNoFiles(plan));

/** Whether the rest of the plan allows what it says comes next. */
function isPossible(plan: RemovePlan): boolean {
  const { next, refusals, retired, expect, preview } = plan;
  if ((next === 'blocked') !== refusals.length > 0) return false;
  if (next === 'blocked' || next === 'remove') return true;
  if (retired === undefined || expect.repair.length > 0) return false;
  return next === 'preview' ? preview !== undefined : isOver(plan);
}

/** The plan the server answered for this source; anything else is thrown. */
export function planIn(answer: unknown, asked: { site: string; source: string }): RemovePlan {
  const isAsked = isObject(answer) && answer.site === asked.site && answer.source === asked.source;
  if (isAsked && isPlan(answer)) {
    const plan = answer as unknown as RemovePlan;
    if (isPossible(plan)) return plan;
  }
  throw new UnusableAnswer('The server’s answer about the removal cannot be used.');
}
