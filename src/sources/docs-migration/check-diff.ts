// The review artifact of `foliwake drive check --diff-against`: what an edit changed in a lesson. The converter's
// Markdown of both documents as a unified line diff (the hunks are compare.ts hunksOf, the alignment to-docs uses),
// each hunk headed by the slide and block it falls in; and the compiled pages compared by compare.ts differences
// (title, description, page fields, body lines; what compare-notes.ts accepts, a heading ID or a line break, is
// counted as a note). An image is named in the diff by its Docs object ID (`doc-media/<object ID>`), which an edit
// keeps, not by the media name of its bytes, which differ between stand-ins and downloaded images and are shared
// by two images with the same bytes: the reader converts each document once more with those names (comparable).
import { type Comparison, type CompiledPage, type Hunk, differences, hunksOf } from './compare.js';

export interface DiffHunk {
  /**
   * The lines of the hunk in the before and now Markdown, as unified diff ranges: the first line (1-based) and
   * the count; an empty side starts at the line before it (0 at the top).
   */
  before: { start: number; count: number };
  now: { start: number; count: number };
  /** the slide (its `## ` heading) and the block (`:::name`) the hunk is in, in the Markdown now */
  context: string;
  /** the lines: ' ' unchanged, '-' before only, '+' now only, '\' a side without a final line end */
  lines: string[];
}

export interface CheckDiff {
  /** the Markdown hunks (empty: the same Markdown) */
  markdown: DiffHunk[];
  /** the compiled pages compared (null: not compared, see `compiledNote`) */
  compiled: Comparison | null;
  /** why the compiled pages were not compared; null when they were */
  compiledNote: string | null;
}

interface Side {
  /** the converter's Markdown with each image named by its object ID */
  comparable: string;
  imagesDownloaded: boolean;
  compiled: CompiledPage | null;
}

const CONTEXT = 3;
const NO_LINE_END = '\\ No newline at end of file';

/** The differences from `before` to `now`. */
export async function diffOf(before: Side, now: Side): Promise<CheckDiff> {
  const markdown = unifiedDiff(before.comparable, now.comparable);
  const [left, right] = [before.compiled, now.compiled];
  if (left === null || right === null) return { markdown, compiled: null, compiledNote: 'a version was not compiled' };
  const note = compiledProblem(left, right, before.imagesDownloaded === now.imagesDownloaded);
  if (note !== null) return { markdown, compiled: null, compiledNote: note };
  return { markdown, compiled: await differences(left, right), compiledNote: null };
}

/** Why two compiled pages cannot be compared fairly (null: they can). */
function compiledProblem(left: CompiledPage, right: CompiledPage, sameImages: boolean): string | null {
  if (left.errors.length > 0 || right.errors.length > 0) return 'a version has errors (its body is not compiled)';
  if (!sameImages) return 'the images of only one version were downloaded';
  return null;
}

/** The unified diff of two texts: changes with CONTEXT unchanged lines around them, near ones in one hunk. */
export function unifiedDiff(before: string, now: string): DiffHunk[] {
  const [left, right] = [linesOf(before), linesOf(now)];
  return groupsOf(placed(hunksOf(keysOf(left), keysOf(right)))).map((group) => hunkOf(group, left, right));
}

interface Lines {
  lines: string[];
  /** whether the text ends with a line end (a last line without one is marked, as diff does) */
  ended: boolean;
}

/** The physical lines of a text: a final line end ends the last line, it does not start an empty one. */
function linesOf(text: string): Lines {
  if (text === '') return { lines: [], ended: true };
  const ended = text.endsWith('\n');
  return { lines: (ended ? text.slice(0, -1) : text).split('\n'), ended };
}

/** The lines as compared: a last line with its line end differs from the same text without one. */
function keysOf(side: Lines): string[] {
  if (side.ended || side.lines.length === 0) return side.lines;
  return [...side.lines.slice(0, -1), `${side.lines[side.lines.length - 1]}\u0000`];
}

/** A run of changes with where it starts on the now side too. */
interface Placed extends Hunk {
  rightAt: number;
}

function placed(hunks: Hunk[]): Placed[] {
  let shift = 0;
  return hunks.map((hunk) => {
    const out = { ...hunk, rightAt: hunk.at + shift };
    shift += hunk.right.length - hunk.left.length;
    return out;
  });
}

/** Changes whose context would overlap or touch, together. */
function groupsOf(hunks: Placed[]): Placed[][] {
  const groups: Placed[][] = [];
  for (const hunk of hunks) {
    const last = groups[groups.length - 1];
    const previous = last?.[last.length - 1];
    if (last && previous && hunk.at - (previous.at + previous.left.length) <= 2 * CONTEXT) last.push(hunk);
    else groups.push([hunk]);
  }
  return groups;
}

function hunkOf(group: Placed[], left: Lines, right: Lines): DiffHunk {
  const first = group[0] as Placed;
  const last = group[group.length - 1] as Placed;
  const from = Math.max(0, first.at - CONTEXT);
  const to = Math.min(left.lines.length, last.at + last.left.length + CONTEXT);
  const lines: string[] = [];
  const common = (at: number) => lineAt(' ', left, at, left.ended);
  let at = from;
  for (const change of group) {
    for (; at < change.at; at += 1) lines.push(...common(at));
    const end = change.at + change.left.length;
    for (let k = change.at; k < end; k += 1) lines.push(...lineAt('-', left, k, left.ended));
    const rightEnd = change.rightAt + change.right.length;
    for (let k = change.rightAt; k < rightEnd; k += 1) lines.push(...lineAt('+', right, k, right.ended));
    at = end;
  }
  for (; at < to; at += 1) lines.push(...common(at));
  const leftCount = lines.filter((line) => line[0] === ' ' || line[0] === '-').length;
  const rightCount = lines.filter((line) => line[0] === ' ' || line[0] === '+').length;
  const rightFrom = first.rightAt - (first.at - from);
  return {
    before: { start: leftCount === 0 ? from : from + 1, count: leftCount },
    now: { start: rightCount === 0 ? rightFrom : rightFrom + 1, count: rightCount },
    context: contextAt(right.lines, Math.min(first.rightAt, Math.max(0, right.lines.length - 1))),
    lines,
  };
}

/** Line `at` of a side with its mark, and the no-line-end note after the last line of a text without one. */
function lineAt(mark: string, side: Lines, at: number, ended: boolean): string[] {
  const line = `${mark}${side.lines[at]}`;
  return at === side.lines.length - 1 && !ended ? [line, NO_LINE_END] : [line];
}

const SLIDE = /^## (.*)$/;
const BLOCK_OPEN = /^:::([a-z][a-z0-9-]*)/;
const BLOCK_CLOSE = /^:::\s*$/;

/** The slide and the open block at line `index` of the Markdown (`slide «…» › block question`). */
export function contextAt(lines: readonly string[], index: number): string {
  let slide: string | null = null;
  let block: string | null = null;
  for (const line of lines.slice(0, index + 1)) {
    if (BLOCK_CLOSE.test(line)) block = null;
    else if (BLOCK_OPEN.test(line)) block = (line.match(BLOCK_OPEN) as RegExpMatchArray)[1] as string;
    else if (block === null && SLIDE.test(line)) slide = (line.match(SLIDE) as RegExpMatchArray)[1] as string;
  }
  const parts = [slide === null ? null : `slide «${slide}»`, block === null ? null : `block ${block}`];
  return parts.filter((part) => part !== null).join(' › ');
}
