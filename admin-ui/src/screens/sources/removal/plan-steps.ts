// What a plan of the server says comes next, which steps a yes to it covers, and whether another plan is still the one
// that was agreed to. No React here.
import type { RemovePlan } from '../../../api/source-removal-types';

export type RemovalStep = 'repair' | 'remove' | 'preview' | 'compare';

export const isRepair = ({ expect }: RemovePlan): boolean => expect.repair.length > 0;

/** The step that is sent for this plan. */
export function stepOf(plan: RemovePlan): RemovalStep {
  if (isRepair(plan)) return 'repair';
  if (plan.next === 'preview') return 'preview';
  return plan.retired === undefined || plan.inSettings ? 'remove' : 'compare';
}

/** The steps a yes to this plan is for: what the question names, and nothing else. */
export function coveredBy(plan: RemovePlan): readonly RemovalStep[] {
  const step = stepOf(plan);
  if (step === 'repair') return ['repair'];
  if (step === 'compare' && plan.preview?.problem === null) return ['compare'];
  return ['remove', 'preview', 'compare'];
}

/** The server refuses because work of the site has not ended; what stopped halfway can be finished. */
export const waitsForWork = ({ refusals }: RemovePlan): boolean =>
  refusals.some(({ code }) => code === 'SOURCE_REMOVE_UNFINISHED');

const stepKey = ({ next, retired, inSettings, expect }: RemovePlan): string =>
  JSON.stringify([next, retired !== undefined, inSettings, expect.repair]);

/** Whether the same step is still to be done: a request without an answer changed nothing that shows. */
export const isSameStep = (a: RemovePlan, b: RemovePlan): boolean => stepKey(a) === stepKey(b);

const contentOf = ({ warnings: _, ...plan }: RemovePlan): string => JSON.stringify(plan);

/** Whether the plan of now is the one that was shown. A warning may be gone, but a new one was not agreed to. */
export function isSamePlan(shown: RemovePlan, now: RemovePlan): boolean {
  const known = new Set(shown.warnings.map(({ code }) => code));
  return contentOf(shown) === contentOf(now) && now.warnings.every(({ code }) => known.has(code));
}
