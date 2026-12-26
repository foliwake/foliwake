// The one place where a failure inside an operation becomes the message that its result, its record and every answer
// about it show. A failure of the store is told in fixed words; its own words go to the operator's log.
import { log } from '../observability/logging.js';
import { STORE_FAILURE_TEXTS, storeErrorOf } from '../store/failure-text.js';
import { PublishError } from './errors.js';
import { messageOf } from './facts.js';

export function toldFailure(error: unknown): string | undefined {
  const failure = error instanceof PublishError ? null : storeErrorOf(error);
  if (failure === null) return messageOf(error);
  log('errors').warn`a store failure of an operation is told without its details; it says: ${messageOf(error)}`;
  return STORE_FAILURE_TEXTS[failure.kind];
}

/** The same as a whole message about a failure of the store. */
export const storeFailure = (error: unknown): string => `Store failure: ${toldFailure(error)}`;
