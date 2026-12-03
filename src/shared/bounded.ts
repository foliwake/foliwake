// Independent async work on a bounded number of lanes (store requests of one step: code files, records).
//
// At most `limit` calls of `fn` run at once. The call settles only after every started call has
// settled; it then rejects with the failure of the EARLIEST item in input order (never the one that
// happened to fail first in time: the reported error does not depend on latency), and no new item
// is started after a failure, so a caller never writes anything that depends on the batch after part
// of it failed. Items start in input order, so every item before a failed one has started: the
// error reported is that of the first failing item of the whole list.
export async function forEachBounded<T>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError(`forEachBounded: limit must be a positive integer, got ${String(limit)}`);
  let next = 0;
  let first: { index: number; error: unknown } | null = null; // the earliest failing item so far
  const record = (index: number, error: unknown): void => {
    if (first === null || index < first.index) first = { index, error };
  };
  const lane = async (): Promise<void> => {
    while (first === null && next < items.length) {
      const index = next++;
      try {
        await fn(items[index] as T, index);
      } catch (error) {
        record(index, error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (first !== null) throw (first as { index: number; error: unknown }).error;
}

/** Like forEachBounded, collecting each item's result in input order. */
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  await forEachBounded(items, limit, async (item, index) => {
    out[index] = await fn(item, index);
  });
  return out;
}
