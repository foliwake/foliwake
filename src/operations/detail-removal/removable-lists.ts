// The long lists of a finished operation that nothing reads any more, and the bytes that its row would lose without
// them. In an intent only the operation itself reads them, while it is open. In the result of a sync they become empty
// lists beside their counts, so that the result still fits its schema. A field that is not named here stays.
import type { PublishIntent } from '../../publish/db.js';
import type { ScopeReport } from '../../sources/scoped.js';

const INTENT_LISTS = [
  'snapshot',
  'selected',
  'preview_selected',
  'dialect_basis',
  'redirect_urls',
  'linked_files',
] as const satisfies ReadonlyArray<keyof PublishIntent>;

const SCOPE_LISTS = [
  'requested',
  'read',
  'readRequested',
  'readNotRequested',
  'retained',
  'removed',
  'confirmed',
  'affected',
] as const satisfies ReadonlyArray<keyof ScopeReport>;

export type JsonRecord = Record<string, unknown>;
export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');

/** A row without its lists also notes when they went: a time as text. */
const NOTE_BYTES = '2026-01-01T00:00:00.000Z'.length;

/** 0 when the counts and the note would take more than the lists do. */
const netBytes = (before: string, after: unknown): number =>
  Math.max(0, bytesOf(before) - bytesOf(JSON.stringify(after)) - NOTE_BYTES);

/** Net bytes that the stored intent `text`, parsed as `intent`, would lose. */
export function intentSaving(text: string, intent: JsonRecord): number {
  const lists: ReadonlySet<string> = new Set(INTENT_LISTS);
  const kept = Object.entries(intent).filter(([key]) => !lists.has(key));
  return netBytes(text, Object.fromEntries(kept));
}

interface Emptied {
  value: JsonRecord;
  /** How many entries each list had; without those that were empty. */
  counts: Record<string, number>;
}

function emptied(record: JsonRecord, lists: readonly string[]): Emptied {
  const value = { ...record };
  const counts: Record<string, number> = {};
  for (const name of lists) {
    const list = record[name];
    if (!Array.isArray(list) || list.length === 0) continue;
    value[name] = [];
    counts[name] = list.length;
  }
  return { value, counts };
}

function outcomeWithoutLists(outcome: JsonRecord): JsonRecord {
  const { value, counts } = emptied(outcome, ['items']);
  if (!isRecord(outcome.scope)) return { ...value, removedCounts: counts };
  const scope = emptied(outcome.scope, SCOPE_LISTS);
  return { ...value, scope: scope.value, removedCounts: { ...counts, scope: scope.counts } };
}

const isOutcome = (value: unknown): value is JsonRecord => isRecord(value) && Array.isArray(value.items);

/** Net bytes that the stored result `text` of a sync would lose; null: it is not the result of a sync. */
export function syncSaving(text: string, result: unknown): number | null {
  if (!isRecord(result) || !Array.isArray(result.results) || !result.results.every(isOutcome)) return null;
  return netBytes(text, { ...result, results: result.results.map(outcomeWithoutLists) });
}
