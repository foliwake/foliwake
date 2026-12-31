// A finished operation without its long lists, and the bytes that its row would lose. In an intent only the operation
// itself reads them, while it is open. In the result of a sync they become empty lists beside their counts, so that the
// result still fits its schema. Nothing here writes. A field that is not named here stays.
import type { z } from 'zod';

import type { syncOutcome } from '../../core/sources/sync-schema.js';
import { INTENT_FIELDS } from '../../publish/intent-facts.js';
import type { ScopeReport } from '../../sources/scoped.js';

type Decided<T> = Record<keyof T, 'fact' | 'list'>;

// As INTENT_FIELDS: a new field of a sync's answer does not compile until somebody decides which it is.
const OUTCOME_FIELDS = {
  site: 'fact',
  source: 'fact',
  plugin: 'fact',
  mode: 'fact',
  status: 'fact',
  accepted: 'fact',
  code: 'fact',
  message: 'fact',
  attempt: 'fact',
  snapshot: 'fact',
  selected: 'fact',
  config_digest: 'fact',
  consistency: 'fact',
  revision: 'fact',
  binding: 'fact',
  items: 'list',
  diagnostics: 'fact',
  problems: 'fact',
  retryAfterMs: 'fact',
  acquisition: 'fact',
  // Its own lists go one by one (SCOPE_FIELDS).
  scope: 'fact',
  removedCounts: 'fact',
} as const satisfies Decided<z.output<typeof syncOutcome>>;

const SCOPE_FIELDS = {
  mode: 'fact',
  requested: 'list',
  fallback: 'fact',
  baseline: 'fact',
  listed: 'fact',
  read: 'list',
  readRequested: 'list',
  readNotRequested: 'list',
  retained: 'list',
  removed: 'list',
  media: 'fact',
  confirmed: 'list',
  affected: 'list',
} as const satisfies Decided<ScopeReport>;

const listsOf = (fields: Readonly<Record<string, 'fact' | 'list'>>): string[] =>
  Object.keys(fields).filter((name) => fields[name] === 'list');

const INTENT_LISTS: ReadonlySet<string> = new Set(listsOf(INTENT_FIELDS));
const OUTCOME_LISTS = listsOf(OUTCOME_FIELDS);
const SCOPE_LISTS = listsOf(SCOPE_FIELDS);

export type JsonRecord = Record<string, unknown>;
export const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');

/** A row without its lists also notes when they went: a time as text. */
const NOTE_BYTES = '2026-01-01T00:00:00.000Z'.length;

/** 0 when the counts and the note would take more than the lists do. */
const netBytes = (before: string, after: unknown): number =>
  Math.max(0, bytesOf(before) - bytesOf(JSON.stringify(after)) - NOTE_BYTES);

/** An intent without its lists: its facts, and every field that this version does not know. */
export const reducedIntent = (intent: JsonRecord): JsonRecord =>
  Object.fromEntries(Object.entries(intent).filter(([key]) => !INTENT_LISTS.has(key)));

/** Net bytes that the stored intent `text`, parsed as `intent`, would lose. */
export const intentSaving = (text: string, intent: JsonRecord): number => netBytes(text, reducedIntent(intent));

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

/** How many items it had is always said, also none; of the lists of its scope only those that had any. */
function reducedOutcome(outcome: JsonRecord): JsonRecord {
  const { value, counts } = emptied(outcome, OUTCOME_LISTS);
  const removedCounts = { items: 0, ...counts };
  if (!isRecord(outcome.scope)) return { ...value, removedCounts };
  const scope = emptied(outcome.scope, SCOPE_LISTS);
  return { ...value, scope: scope.value, removedCounts: { ...removedCounts, scope: scope.counts } };
}

const isOutcome = (value: unknown): value is JsonRecord => isRecord(value) && Array.isArray(value.items);

/** The result of a sync without its lists; null: it is not the result of a sync. */
export function reducedSyncResult(result: unknown): JsonRecord | null {
  if (!isRecord(result) || !Array.isArray(result.results) || !result.results.every(isOutcome)) return null;
  return { ...result, results: result.results.map(reducedOutcome) };
}

/** Net bytes that the stored result `text` of a sync would lose; null: it is not the result of a sync. */
export function syncSaving(text: string, result: unknown): number | null {
  const reduced = reducedSyncResult(result);
  return reduced === null ? null : netBytes(text, reduced);
}
