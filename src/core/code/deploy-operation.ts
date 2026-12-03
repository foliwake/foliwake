// `code.deploy` as a row of the operations table (src/core/operations/table.ts): `operation list` and
// `operation get` show it while it runs, with its steps, its stage ("rebuild: 120 of 900 pages", the
// wait for another deploy's lock) and, at the end, its answer.
//
// It does not go through the executor. The executor accepts work, runs it in the background and answers
// the row; a deploy answers its own JSON when it is done (the forced command and the CLI read that),
// checks the caller's grant again right before its commit, and may wait up to 10 minutes for its site's
// lock first. So the deploy records itself in the same table as this process's work: accepted and
// claimed at once (no retry key: a deploy is idempotent by its commit and sequence, ALREADY_LIVE), its
// lease renewed while it runs, progress and outcome written only while it holds the claim. A row whose
// process is gone is settled by recovery (src/core/operations/recover.ts) and never run again.
//
// Losing the row is fenced on both sides. The lease is renewed on a timer, whatever the deploy does
// (waiting for the lock, a long rebuild), and recovery takes a deploy's row only while it holds the
// site's deploy lock itself, so never from a deploy that holds that lock. A deploy whose row was taken
// anyway (its process stalled past the lease while it waited for the lock) finds out at its next
// check: after it gets the lock and before every step, the release among them. It then stops
// (DEPLOY_CLAIM_LOST) and never releases.
import path from 'node:path';

import { withContext } from '../../observability/context.js';
import { log } from '../../observability/logging.js';
import { ProgressTracker, type StepProgress } from '../../observability/progress.js';
import { recordActiveTrace } from '../../observability/trace-link.js';
import { refusal, toCoreFailure } from '../errors.js';
import { type Grant, organizationOf } from '../grants.js';
import { engineError } from '../operations/engine-errors.js';
import { DEFAULT_LEASE_MS, requestHash, thisProcess } from '../operations/executor.js';
import { openOperationTable } from '../operations/table.js';
import type { CoreSite } from '../runtime.js';
import { type CodeDeploy, type codeDeployInput, codeDeploySchema } from './schemas.js';
import type { z } from 'zod';

/** The lock that lets one deploy of a site run at a time; recovery holds it to take a deploy's row. */
export const deployLockOf = (stateDir: string): string => path.join(stateDir, 'code-deploy.lock');

/** What a deploy calls before each piece of work: throws DEPLOY_CLAIM_LOST once its row is no longer its own. */
export type Fence = () => void;

const claimLost = () => refusal('DEPLOY_CLAIM_LOST', 'conflict', 'This deploy lost its operation to recovery (its process stalled longer than its lease) and stopped before its next step; nothing more was changed and nothing was released by it after that. Run the deploy again.');

/** A deploy that did what it was asked: released, or prepared for a manual release (CLI exit 0 or 3). */
const succeeded = (answer: CodeDeploy): boolean => answer.result === 'released' || (answer.result === 'prepared' && answer.mode === 'manual');

/** The steps as a deploy ends: without success its last step that ran failed; a step that never ran is skipped. */
export function finalSteps(steps: readonly StepProgress[], ok: boolean): StepProgress[] {
  let last = -1;
  steps.forEach((step, index) => {
    if (step.state !== 'pending') last = index;
  });
  return steps.map((step, index) => {
    if (step.state === 'pending') return { ...step, state: 'skipped' };
    if (!ok && index === last) return { ...step, state: 'failed' };
    return { ...step };
  });
}

export interface DeployOperationOptions {
  /** The deploy's steps in the order they may run (the names of the answer's `timings.steps`). */
  steps: readonly string[];
  now?: () => Date;
  leaseMs?: number;
}

/**
 * Runs `deploy` (given its operation ID) as the row of a `code.deploy` operation in the site's state
 * database `dbPath`, inside the context of the site and the operation, with its progress tracked.
 * Resolves to the deploy's answer, or rejects with its error, as `deploy` does; the row says the same.
 */
export async function asDeployOperation(dbPath: string, site: CoreSite, grant: Grant, input: z.output<typeof codeDeployInput>, deploy: (operation: string, fence: Fence) => Promise<CodeDeploy>, { steps, now = () => new Date(), leaseMs = DEFAULT_LEASE_MS }: DeployOperationOptions): Promise<CodeDeploy> {
  const table = await openOperationTable(dbPath);
  try {
    const { row } = table.accept({ kind: 'code.deploy', org: organizationOf(site), site: site.id, input, principal: grant.principal, idempotencyKey: null, requestHash: requestHash('code.deploy', input), leaseUntil: now().getTime() + leaseMs, now: now() });
    const id = row.operation.id;
    const generation = table.claim(id, { state: 'queued', generation: row.claimGeneration }, thisProcess(), now().getTime() + leaseMs);
    if (generation === null) throw refusal('DEPLOY_CANCELLED', 'conflict', 'The deploy was cancelled before it started; nothing was changed.');
    // The deploy runs in its caller's trace (a CLI command, an API mutation): the row records that trace.
    recordActiveTrace((traceId) => table.recordTrace(id, traceId));
    // A lost claim (recovery took the row of a process it judged gone) stops the renewals; the deploy
    // itself goes on to its answer, and the row keeps what recovery wrote.
    const lease = setInterval(() => {
      if (table.renew(id, generation, now().getTime() + leaseMs)) return;
      clearInterval(lease);
      log('deploy').warn('The deploy lost its operation row to recovery; it goes on, the row is not updated any more.');
    }, Math.floor(leaseMs / 3));
    lease.unref();
    const fence: Fence = () => {
      if (!table.holds(id, generation)) throw claimLost();
    };
    const tracker = new ProgressTracker({
      name: 'code deploy',
      steps,
      row: { stage: (stage) => table.progress(id, generation, { stage }), steps: (steps) => table.progress(id, generation, { steps }) },
    });
    try {
      const answer = await withContext({ site: site.id, operation: id }, () => tracker.run(() => deploy(id, fence)), site.privateValues);
      const ok = succeeded(answer);
      const error = ok ? {} : { error: engineError(answer.code ?? 'DEPLOY_FAILED', answer.reason ?? 'The deploy did not release its code.') };
      const written = table.finish(id, generation, { state: ok ? 'succeeded' : 'failed', result: codeDeploySchema.parse(answer), steps: finalSteps(tracker.steps(), ok), ...error }, now());
      if (!written) log('deploy').warn('The deploy answered, but its operation row was taken by recovery: the row keeps what recovery wrote.');
      return answer;
    } catch (error) {
      if (!table.finish(id, generation, { state: 'failed', error: toCoreFailure(error).coreError, steps: finalSteps(tracker.steps(), false) }, now())) log('deploy').warn('The deploy failed after recovery took its operation row: the row keeps what recovery wrote.');
      throw error;
    } finally {
      clearInterval(lease);
    }
  } finally {
    table.close();
  }
}
