// The result a preview or publication job keeps: what the engine answered, with the ID its own operation has.
import type { Job, JobStep } from './jobs.js';
import { type ComparedOutcome, previewResultChanges } from './preview-result.js';

export function jobResult(
  kind: 'preview' | 'publish',
  outcome: ComparedOutcome,
  steps: readonly JobStep[],
): Job['result'] {
  const { result, inputs, warnings, refresh } = outcome;
  const synced = steps.flatMap((step) => (step.kind === 'sync' && step.changes ? [step.changes] : []));
  const waited = refresh?.state === 'done' || refresh?.state === 'pending' ? refresh.state : null;
  return {
    operationId: result.operationId,
    state: result.state,
    siteRelease: result.siteRelease ?? null,
    generation: result.generation ?? null,
    inputs,
    warnings,
    refresh: waited,
    ...(kind === 'preview' ? { changes: previewResultChanges(outcome, synced) } : {}),
  };
}
