// Method choice by budgets, made BEFORE any download (design §2.5; GA-3,
// GAQ-2). Pure: every input is known before the first byte is fetched.
//
//   perFile = { requests: N (+N when the provider needs a REST call per file), bytes: B, time: N / filesPerSecond }
//   archive = { requests: 2 (GitHub with a token) | 1, bytes: A, time: archiveSetupSeconds + A / bytesPerSecond, needs a bucket token (GitLab) }
//   candidates: requests ≤ min(R_host − reserve, R_job), bytes ≤ D_job (unknown bytes are not pre-checked:
//               the download budget stops the transfer), per-file only within perFileMaxFiles/Bytes unless
//               it is the only candidate
//   choose: least time, ties → fewer bytes; none → SOURCE_LIMIT_EXCEEDED (job budget) or
//           SOURCE_RATE_LIMITED + retryAfterMs (host budget); nothing is downloaded.
// A throttling response later in the job NEVER changes the method (GA-8): the job fails retryable.
import type { AcquisitionOptions } from './provider.js';

export interface PlanInput {
  /** Files to download (selected, within the cap, not cached). */
  files: number;
  /** Their bytes (null: unknown — GitLab listings carry no sizes). */
  bytes: number | null;
  /** Estimated archive bytes (measured earlier, provider estimate, or per-file estimate), null: unknown. */
  archiveBytes: number | null;
  /** Requests one archive download costs (GitHub with a token: 2). */
  archiveRequests: number;
  /** Remaining requests of the host window for this principal (null: unknown). */
  hostRemaining: { limit: number; remaining: number; resetMs: number | null } | null;
  /** Requests left in the job's budget. */
  jobRequests: number;
  /** Download bytes left in the job's budget. */
  jobBytes: number;
  /** An archive bucket token is available before the deadline (true when no bucket applies). */
  archiveToken: boolean;
  now: number;
  options: Pick<AcquisitionOptions, 'perFileMaxFiles' | 'perFileMaxBytes' | 'filesPerSecond' | 'bytesPerSecond' | 'archiveSetupSeconds' | 'hostReserveFraction' | 'hostReserveMinimum' | 'method'>;
}

export type Plan =
  | { method: 'none' }
  | { method: 'per-file' | 'archive'; requests: number; bytes: number | null; seconds: number }
  | { refuse: 'job'; message: string }
  | { refuse: 'host'; message: string; retryAfterMs: number };

export function plan(input: PlanInput): Plan {
  if (input.files === 0) return { method: 'none' };
  const o = input.options;
  const reserve = input.hostRemaining ? Math.max(o.hostReserveMinimum, Math.ceil(o.hostReserveFraction * input.hostRemaining.limit)) : 0;
  const host = input.hostRemaining ? Math.max(0, input.hostRemaining.remaining - reserve) : Number.POSITIVE_INFINITY;
  const perFile = { method: 'per-file' as const, requests: input.files, bytes: input.bytes, seconds: input.files / o.filesPerSecond };
  const archive = { method: 'archive' as const, requests: input.archiveRequests, bytes: input.archiveBytes, seconds: input.archiveBytes === null ? Number.POSITIVE_INFINITY : o.archiveSetupSeconds + input.archiveBytes / o.bytesPerSecond };
  const fitsJob = (c: { requests: number; bytes: number | null }): boolean => c.requests <= input.jobRequests && (c.bytes === null || c.bytes <= input.jobBytes);
  const fitsHost = (c: { requests: number }): boolean => c.requests <= host;
  const all = [perFile, ...(input.archiveToken ? [archive] : [])].filter((c) => o.method === 'auto' || c.method === o.method);
  const jobOk = all.filter(fitsJob);
  const ok = jobOk.filter(fitsHost);
  if (ok.length === 0) {
    if (jobOk.length > 0) {
      const reset = input.hostRemaining?.resetMs ?? null;
      return { refuse: 'host', message: `the host's remaining request budget for this account (${input.hostRemaining?.remaining ?? 0}, reserve ${reserve}) does not cover the download; nothing was downloaded`, retryAfterMs: reset !== null ? Math.max(0, reset - input.now) : 60_000 };
    }
    if (o.method === 'archive' && !input.archiveToken) return { refuse: 'host', message: 'the archive endpoint has no capacity before the deadline', retryAfterMs: 60_000 };
    return { refuse: 'job', message: `the download (${input.files} files${input.bytes !== null ? `, ${input.bytes} bytes` : ''}) does not fit the job's request or download budget; nothing was downloaded` };
  }
  // Per-file is preferred only within its experimental thresholds, unless it is the only candidate.
  const withinThresholds = (c: typeof perFile | typeof archive): boolean => c.method !== 'per-file' || (input.files <= o.perFileMaxFiles && (input.bytes === null || input.bytes <= o.perFileMaxBytes));
  const preferred = ok.filter(withinThresholds);
  const pool = preferred.length > 0 ? preferred : ok;
  pool.sort((a, b) => a.seconds - b.seconds || (a.bytes ?? Number.POSITIVE_INFINITY) - (b.bytes ?? Number.POSITIVE_INFINITY));
  return pool[0] as Plan;
}
