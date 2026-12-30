// A failure the engine reported as a result (not thrown), as a CoreError. The
// engine's stable code stays; the category says what a client may do about it.
// The text is the engine's, scrubbed by the caller, or a fixed one. It is a message: no words of file system errors.
import type { CoreError } from '../errors.js';
import { toldMessage } from '../../observability/hidden-errors.js';

const CONFLICTS = new Set([
  'PUBLISH_SUPERSEDED',
  'PUBLISH_CONFLICT',
  'PUBLISH_ALREADY_INITIALIZED',
  'SOURCE_SUPERSEDED',
  'SOURCE_SELECTION_CHANGED',
  'SOURCE_CONFIG_CHANGED',
  'SCOPED_BASELINE_CHANGED',
  'BRANCH_SUPERSEDED',
  'RECOVERY_NOT_CONFIRMED',
  'BRANCH_CONFLICT',
  'BRANCH_LABEL_COLLISION',
]);
const NOT_FOUND = new Set([
  'PUBLISH_NOT_LIVE',
  'PUBLISH_NOT_IN_PREVIEW',
  'PUBLISH_PAGE_NOT_FOUND',
  'PUBLISH_ROLLBACK_TARGET_UNKNOWN',
  'SOURCE_UNKNOWN',
  'BRANCH_NOT_FOUND',
]);
const BUSY = new Set(['STATE_LOCKED', 'SOURCE_SYNC_BUSY', 'BUSY']);
const UNAVAILABLE = new Set(['SOURCE_RATE_LIMITED', 'SOURCE_UNAVAILABLE', 'STORE_UNAVAILABLE', 'BRANCH_STORE_FAILED']);

export function engineError(code: string, text: string): CoreError {
  const message = toldMessage(text);
  if (CONFLICTS.has(code)) return { code, category: 'conflict', retryable: false, message };
  if (NOT_FOUND.has(code)) return { code, category: 'not_found', retryable: false, message };
  if (BUSY.has(code)) return { code, category: 'busy', retryable: true, message };
  if (UNAVAILABLE.has(code)) return { code, category: 'unavailable', retryable: true, message };
  if (code === 'SOURCE_CANCELLED') return { code, category: 'refused', retryable: true, message };
  return { code, category: 'refused', retryable: false, message };
}
