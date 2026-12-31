// One read, and one parse, for every caller who asks for the same immutable thing while it is on its way: a burst of
// requests for a large record would otherwise hold one copy each. What stays after the read is a cache's concern.

/** The reads that have not ended, by name. */
export type ReadsUnderWay = Map<string, Promise<unknown>>;

/**
 * The read of `name` that is under way, or the one `read` begins. All its callers get its one result, a failure too;
 * a failure is not kept: who asks after it reads again. `keep` gets the value first, unless `name` was taken out of
 * `underWay` meanwhile.
 */
export function shareRead<T>(
  underWay: ReadsUnderWay,
  name: string,
  read: () => Promise<T>,
  keep: (value: T) => void = () => {},
): Promise<T> {
  const known = underWay.get(name);
  if (known) return known as Promise<T>;
  const begun = read();
  underWay.set(name, begun);
  const isCurrent = () => underWay.get(name) === begun && underWay.delete(name);
  const ended = (value: T) => {
    if (isCurrent()) keep(value);
  };
  begun.then(ended, isCurrent);
  return begun;
}
