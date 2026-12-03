// The caller's precommit check of a publication or preview: bounded, run right
// before every CAS of the operation, fail closed (src/publish/index.ts runs it).
import type { PrecommitCheck, PrecommitContext } from './publisher-requests.js';
import { PublishError } from './errors.js';

/** Default bound of a precommit check (`precommitTimeoutMs`). */
const DEFAULT_PRECOMMIT_TIMEOUT_MS = 30_000;

/** A validated check of one operation. */
export interface RegisteredPrecommit {
  check: PrecommitCheck;
  timeoutMs: number;
}

/** The request's check, validated; null when it has none. */
export function checkedPrecommit(check: unknown, timeoutMs: unknown): RegisteredPrecommit | null {
  if (check === undefined || check === null) return null;
  if (typeof check !== 'function') throw new PublishError('PUBLISH_BAD_REQUEST', '`precommit` must be a function.');
  const ms = timeoutMs === undefined ? DEFAULT_PRECOMMIT_TIMEOUT_MS : timeoutMs;
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) throw new PublishError('PUBLISH_BAD_REQUEST', '`precommitTimeoutMs` must be a positive number of milliseconds.');
  return { check: check as PrecommitCheck, timeoutMs: ms };
}

const messageOf = (error: unknown): string | undefined => {
  const message = error !== null && typeof error === 'object' && 'message' in error ? error.message : undefined;
  return typeof message === 'string' ? message : undefined;
};

/** Runs the check within its time; any throw or no answer is PUBLISH_PRECOMMIT_REJECTED. */
export async function runPrecommitCheck({ check, timeoutMs }: RegisteredPrecommit, context: Omit<PrecommitContext, 'signal'>): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new PublishError('PUBLISH_PRECOMMIT_REJECTED', `The precommit check did not answer within ${timeoutMs} ms; nothing was published (fail closed).`));
    }, timeoutMs);
  });
  try {
    await Promise.race([Promise.resolve().then(() => check({ ...context, signal: controller.signal })), timeout]);
  } catch (error) {
    if (error instanceof PublishError && error.code === 'PUBLISH_PRECOMMIT_REJECTED') throw error;
    throw new PublishError('PUBLISH_PRECOMMIT_REJECTED', messageOf(error) ?? 'The precommit check rejected the commit; nothing was published.', { cause: error });
  } finally {
    clearTimeout(timer);
  }
}
