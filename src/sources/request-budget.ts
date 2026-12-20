// Whose requests a plugin operation spends (structured-content.md §5.5): the job's, or the waiting code's own,
// counted apart against the same limit, so optional work for code waiting in preview never takes a request that live
// work, link closure included, still needs.
import type { JobContext } from './sync-job.js';

export type RequestBudget = 'job' | 'waiting';

/** Counts one request of `budget`; the count after it. */
export function countRequest(job: Pick<JobContext, 'budget' | 'waitingRequests'>, budget: RequestBudget): number {
  if (budget === 'waiting') return (job.waitingRequests = (job.waitingRequests ?? 0) + 1);
  return (job.budget.requests += 1);
}
