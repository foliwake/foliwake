// The text of an error the engine threw, for commands that call it directly (server processes,
// and init/preview/publish until they run on core): store errors with what to do, coded errors
// with their stable code.
import { BRAND } from '@foliwake/release-formats/brand';

import { optionalPropertyOf, propertyOf } from '../publish/records.js';
import { StoreError } from '../store/errors.js';

/** A command line the command refuses: printed as it is, exit status 2. */
export class UsageError extends Error {}

export function describeError(error: unknown): string {
  if (error instanceof StoreError) {
    if (error.kind === 'unavailable') return `Cannot reach the store (${error.message}). Is it running? Start it with \`pnpm store:up\`.`;
    if (error.kind === 'unsupported') return `The store does not support safe publication: ${error.message}`;
    if (error.kind === 'missing_bucket') return error.message;
    return `Store error (${error.kind}): ${error.message}. Run \`${BRAND.command} operation recover\` before retrying.`;
  }
  const cause = optionalPropertyOf(error, 'cause');
  if (cause instanceof StoreError) return describeError(cause);
  // Coded errors (site bindings, repository checks) keep their stable code.
  const code = optionalPropertyOf(error, 'code');
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code) && !String(propertyOf(error, 'message')).includes(code)) return `${code}: ${propertyOf(error, 'message')}`;
  const message = optionalPropertyOf(error, 'message');
  return message === undefined || message === null ? String(error) : String(message);
}
