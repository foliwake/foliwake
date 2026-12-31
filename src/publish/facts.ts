// Small readers the publisher (src/publish/index.ts) uses for facts it must have: a field an
// intent carries at a given state, and the message or retry hint of a caught value.
import type { SnapshotEntry } from './db.js';

// A fact the intent must carry at this point of its state machine; a missing
// one is a programming error (as the TypeError of reading it would have been).
export function required<T>(value: T | null | undefined, what: string, intent: { operation_id: string }): T {
  if (value === null || value === undefined)
    throw new TypeError(`operation ${intent.operation_id}: ${what} is missing`);
  return value;
}

// The prepared pages of an operation by ID.
export function snapshotsById(snapshot: readonly SnapshotEntry[]): ReadonlyMap<string, SnapshotEntry> {
  return new Map(snapshot.map((item) => [item.page_id, item]));
}

// `error.message` of a caught value, when it is a string.
export function messageOf(error: unknown): string | undefined {
  const message = error !== null && typeof error === 'object' && 'message' in error ? error.message : undefined;
  return typeof message === 'string' ? message : undefined;
}

// The `retryAfterMs` a caught value asks for (a busy lock), else 0.
export function retryAfterMsOf(error: unknown): number {
  const asked = error !== null && typeof error === 'object' && 'retryAfterMs' in error ? error.retryAfterMs : 0;
  return typeof asked === 'number' && Number.isFinite(asked) ? asked : 0;
}
