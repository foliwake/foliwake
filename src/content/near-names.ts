// "Did you mean …?": the known names nearest to an unknown one.

/** Levenshtein distance. */
export function editDistance(a: string, b: string): number {
  const row: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j] as number; // j <= b.length: inside the row
      row[j] = Math.min(current + 1, (row[j - 1] as number) + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length] as number;
}

/** The most edits at which a name still counts as near: a third of its length. */
const reachOf = (name: string): number => Math.max(2, Math.ceil(name.length / 3));

/** Up to `count` of `names` nearest to `name`, nearest first; none that is far from it. */
export function nearestNames(name: string, names: Iterable<string>, count: number): string[] {
  const reach = reachOf(name);
  const near: { name: string; edits: number }[] = [];
  for (const candidate of new Set(names)) {
    if (Math.abs(candidate.length - name.length) > reach) continue; // at least that many edits
    const edits = editDistance(name, candidate);
    if (edits <= reach) near.push({ name: candidate, edits });
  }
  near.sort((a, b) => a.edits - b.edits || (a.name < b.name ? -1 : 1));
  return near.slice(0, count).map((found) => found.name);
}
