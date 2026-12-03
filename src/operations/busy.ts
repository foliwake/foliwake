// Retries of steps that only touch the state database (SQLite busy beyond its timeout).
import { optionalPropertyOf } from '../publish/records.js';

/** True for SQLite's "database is locked" / busy errors. */
export function isBusyError(error: unknown): boolean {
  return optionalPropertyOf(error, 'code') === 'ERR_SQLITE_ERROR' && /database is locked|busy/i.test(String(optionalPropertyOf(error, 'message')));
}

/**
 * Retries `fn` when the state database stays busy beyond its busy timeout
 * (every connection waits up to 5 s first). Only for steps that write nothing
 * outside the state database before they can throw.
 */
export async function retryBusy<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isBusyError(error) || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt));
    }
  }
}
