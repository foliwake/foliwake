// The names of a record's members. JSON gives an object of any width, and the language gives its names only all at
// once: that listing is the one step over record data, beside parsing, that no meter can interrupt. It is done here
// and nowhere else, once per walk, and nothing is computed in it. Everything after it, putting the names in order
// included, is metered work.

/** A step that no meter interrupts: see above. */
export const membersOf = (record: object): string[] => Object.keys(record);

/** Names sorted natively in one unit, and names merged in one unit. */
const RUN = 64;

function* sortedRuns(names: readonly string[]): Generator<undefined, string[][]> {
  const runs: string[][] = [];
  for (let from = 0; from < names.length; from += RUN) {
    runs.push(names.slice(from, from + RUN).sort());
    yield;
  }
  return runs;
}

function* merged(one: readonly string[], other: readonly string[]): Generator<undefined, string[]> {
  const all: string[] = [];
  let [i, j] = [0, 0];
  while (i < one.length || j < other.length) {
    const first = j >= other.length || (i < one.length && one[i]! <= other[j]!);
    all.push(first ? one[i++]! : other[j++]!);
    if (all.length % RUN === 0) yield;
  }
  return all;
}

/** The names of `record` in the order of `Array.sort()` (UTF-16 code units), a few at a time. */
export function* sortedMembers(record: object): Generator<undefined, string[]> {
  let runs = yield* sortedRuns(membersOf(record));
  while (runs.length > 1) {
    const next: string[][] = [];
    for (let i = 0; i < runs.length; i += 2) next.push(yield* merged(runs[i]!, runs[i + 1] ?? []));
    runs = next;
  }
  return runs[0] ?? [];
}
