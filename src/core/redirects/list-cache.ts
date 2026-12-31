import type { z } from 'zod';
import type { changeSchema, rowSchema } from './rows.js';

type Item = z.output<typeof changeSchema> | z.output<typeof rowSchema>;
type Entry = { rows: Item[]; bytes: number };

// Charge the serialized row, including both sides and provenance, plus room for object and array overhead.
// Account as we go so even a very large list never needs a second pass to size it.
export function visibleRows() {
  const entry: Entry = { rows: [], bytes: 0 };
  function add(row: Item) {
    entry.bytes += Buffer.byteLength(JSON.stringify(row)) + 128;
    entry.rows.push(row);
  }
  return { entry, add };
}

export function listCache(budget = 16 * 1024 * 1024) {
  const recent = new Map<string, Entry>();
  let used = 0;
  function forget(key: string) {
    const prior = recent.get(key);
    if (prior) used -= prior.bytes;
    recent.delete(key);
  }

  return async (key: string, build: () => Promise<Entry>) => {
    const entry = recent.get(key) ?? (await build());
    if (entry.bytes <= budget) {
      // Another request may have finished the same list while this one was building.
      forget(key);
      recent.set(key, entry);
      used += entry.bytes;
      while (used > budget || recent.size > 4) forget(recent.keys().next().value!);
    }
    return entry.rows;
  };
}
