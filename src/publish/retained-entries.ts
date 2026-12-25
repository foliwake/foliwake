// The entries of a retained channel (retained-channels.ts), however they are held: a content release's record or the
// snapshot of an open operation.
import type { PublishIntent } from './db.js';
import type { ContentEntry } from './records.js';

/** The values of `record`, taken one at a time as they are asked for; only its names are listed at once. */
export function lazyValues(record: Record<string, ContentEntry>): Iterable<ContentEntry> {
  const names = Object.keys(record);
  return {
    *[Symbol.iterator]() {
      for (const name of names) yield record[name]!;
    },
  };
}

/** The same list, as a reader of channels takes it. */
export async function* entriesOf(list: Iterable<ContentEntry>): AsyncIterable<ContentEntry> {
  for (const entry of list) yield entry;
}

/**
 * The entries of a snapshot. `lenient`: what holds no entry is given as it is, for a reader that finds it unreadable as
 * any other entry; else it throws.
 */
export function snapshotEntries(intent: PublishIntent, lenient: boolean): ContentEntry[] {
  const items = intent.snapshot ?? [];
  if (!lenient) return items.map((item) => item.entry);
  const given: unknown[] = Array.isArray(items) ? items : [items];
  return given.map((item) => (item as { entry?: ContentEntry } | null)?.entry as ContentEntry);
}
