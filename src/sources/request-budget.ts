// Whose requests a plugin operation spends (structured-content.md §5.5): the job's, or the waiting code's own,
// counted apart against the same limits, so optional work for code waiting in preview never takes a request (or a
// downloaded byte) that live work, link closure included, still needs. Both the operation itself and every approved
// HTTP request it makes (op.fetch, retries and redirects included) spend the budget the operation was given.
import type { FetchBudget } from './approved-fetch.js';
import type { JobContext } from './sync-job.js';

export type RequestBudget = 'job' | 'waiting';

type Budgets = Pick<JobContext, 'budget' | 'waitingBudget' | 'limits'>;

/**
 * The fetch budget of `budget`: the job's own, or the waiting code's, made once per job with the job's download
 * limit and no `onLimit` (going over it fails that read only, it never stops the job).
 */
export function fetchBudgetOf(job: Budgets, budget: RequestBudget): FetchBudget {
  if (budget === 'job') return job.budget;
  job.waitingBudget ??= { requests: 0, downloaded: 0, maxDownloadBytes: job.limits.maxDownloadBytes };
  return job.waitingBudget;
}

/** Counts one operation of `budget`; the count after it. */
export function countRequest(job: Budgets, budget: RequestBudget): number {
  return (fetchBudgetOf(job, budget).requests += 1);
}
