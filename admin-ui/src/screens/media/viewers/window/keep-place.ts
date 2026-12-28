// The place somebody has read to, in a box that becomes wider or narrower: its lines break elsewhere then, and the same
// distance from the top is another line.

/** A box marked so keeps its place when its window changes. */
export const KEEPS_PLACE = { 'data-keeps-place': true } as const;

const boxIn = (within: HTMLElement): HTMLElement | null => within.querySelector('[data-keeps-place]');

/** Inside the padding of a text and of a cell. */
const INSET = 16;

/** The letter at the top of what is seen, below the head of a table, which stays there; null where there is none. */
function letterAtTop(box: HTMLElement): Range | null {
  const { left, top } = box.getBoundingClientRect();
  const head = box.querySelector('thead')?.offsetHeight ?? 0;
  // Browsers without it keep about the same part of the text.
  const at = document.caretPositionFromPoint?.(left + INSET, top + head + INSET);
  if (!at || !(at.offsetNode instanceof Text) || !box.contains(at.offsetNode)) return null;
  const letter = document.createRange();
  letter.setStart(at.offsetNode, Math.max(0, Math.min(at.offset, at.offsetNode.length - 1)));
  letter.setEnd(at.offsetNode, Math.min(at.offset + 1, at.offsetNode.length));
  return letter;
}

/** How far a letter is below the top of what is seen, the head of a table left out. */
function depthOf(letter: Range, box: HTMLElement): number {
  const head = box.querySelector('thead')?.offsetHeight ?? 0;
  return letter.getBoundingClientRect().top - box.getBoundingClientRect().top - head;
}

/** Remembers the place in the box within an element; the answer scrolls there again, at the new size. */
export function keepPlace(within: HTMLElement): () => void {
  const box = boxIn(within);
  if (box === null || box.scrollTop === 0) return () => {};
  const letter = letterAtTop(box);
  if (letter === null) {
    const part = box.scrollTop / box.scrollHeight;
    return () => void (box.scrollTop = part * box.scrollHeight);
  }
  const depth = depthOf(letter, box);
  return () => void (box.scrollTop += depthOf(letter, box) - depth);
}
