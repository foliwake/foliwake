// The lines two stored versions of a page do not share, for the diff marks of the page drawer
// (PageCompare.tsx): each line of the live text is kept or removed, each line of the prepared text kept
// or added. A longest common subsequence of the lines between the shared start and end; above
// MAX_CELLS of comparison work the middle is left unmarked (`complete: false`) rather than slowing the
// drawer. Pure: tested in test/admin-ui/line-diff.test.js.

export type LineMark = 'same' | 'removed' | 'added';

export interface MarkedLine {
  text: string;
  mark: LineMark;
}

export interface LineDiff {
  live: MarkedLine[];
  preview: MarkedLine[];
  /** false: the texts were too long to compare line by line; the differing middle is unmarked. */
  complete: boolean;
}

/** Comparison work (live lines × prepared lines of the differing middle) the drawer allows. */
export const MAX_CELLS = 1_000_000;

/** Lines equal at the start and at the end of both texts. */
function sharedEnds(a: readonly string[], b: readonly string[]): { start: number; end: number } {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  return { start, end };
}

/** Lengths of the longest common subsequences of the suffixes of `a` and `b`, row by row in one array. */
function lcsTable(a: readonly string[], b: readonly string[]): (i: number, j: number) => number {
  const width = b.length + 1;
  const cells = new Uint32Array((a.length + 1) * width);
  const at = (i: number, j: number): number => cells[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      cells[i * width + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  return at;
}

/** Marks every line of the middles `a` (live) and `b` (prepared) along one longest common subsequence. */
function markMiddle(a: readonly string[], b: readonly string[]): { live: LineMark[]; preview: LineMark[] } {
  const at = lcsTable(a, b);
  const live: LineMark[] = [];
  const preview: LineMark[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      live.push('same');
      preview.push('same');
      i += 1;
      j += 1;
    } else if (j < b.length && (i === a.length || at(i, j + 1) >= at(i + 1, j))) {
      preview.push('added');
      j += 1;
    } else {
      live.push('removed');
      i += 1;
    }
  }
  return { live, preview };
}

const marked = (lines: readonly string[], marks: readonly LineMark[]): MarkedLine[] =>
  lines.map((text, index) => ({ text, mark: marks[index] ?? 'same' }));

/** The marked lines of the live and the prepared text (either may be absent: a new or a removed page). */
export function lineDiff(liveText: string | null, previewText: string | null): LineDiff {
  const a = liveText === null ? [] : liveText.split('\n');
  const b = previewText === null ? [] : previewText.split('\n');
  const { start, end } = sharedEnds(a, b);
  const middleA = a.slice(start, a.length - end);
  const middleB = b.slice(start, b.length - end);
  const complete = middleA.length * middleB.length <= MAX_CELLS;
  const middle = complete
    ? markMiddle(middleA, middleB)
    : { live: middleA.map((): LineMark => 'same'), preview: middleB.map((): LineMark => 'same') };
  const ends = (count: number): LineMark[] => Array.from({ length: count }, () => 'same');
  return {
    live: marked(a, [...ends(start), ...middle.live, ...ends(end)]),
    preview: marked(b, [...ends(start), ...middle.preview, ...ends(end)]),
    complete,
  };
}

/** How many lines with text differ on each side (blank lines between paragraphs are not counted or marked). */
export function changedCount(diff: LineDiff): { removed: number; added: number } {
  const marked = (lines: MarkedLine[], mark: LineMark) => lines.filter((l) => l.mark === mark && l.text.trim() !== '');
  return { removed: marked(diff.live, 'removed').length, added: marked(diff.preview, 'added').length };
}
