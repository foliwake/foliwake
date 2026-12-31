// Small readers the publisher (src/publish/index.ts) uses for facts it must have: a field an
// intent carries at a given state, and the message or retry hint of a caught value.

// Rows by page ID; of two with one ID the first, as a search from the top finds it.
export function firstById<T extends { page_id: string }>(rows: readonly T[]): ReadonlyMap<string, T> {
  const byId = new Map<string, T>();
  for (const row of rows) if (!byId.has(row.page_id)) byId.set(row.page_id, row);
  return byId;
}

// A fact the intent must carry at this point of its state machine; a missing
// one is a programming error (as the TypeError of reading it would have been).
export function required<T>(value: T | null | undefined, what: string, intent: { operation_id: string }): T {
  if (value === null || value === undefined)
    throw new TypeError(`operation ${intent.operation_id}: ${what} is missing`);
  return value;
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
