// What of an SVG is read before the browser draws it: that it is one, and how much there is to draw. The text is parsed
// into a document of its own, which belongs to no page: nothing in it runs and nothing it names is fetched.
import { NotShown } from '../look/problem';

const SVG = 'http://www.w3.org/2000/svg';

/**
 * Shapes and groups the browser may be asked to draw. A few lines can ask for millions, by a `<use>` of a group that
 * holds a `<use>` of a group, and would stop the whole page.
 */
export const DRAWN_MAX = 100_000;

export const DAMAGED = 'The file is damaged, or it is no SVG.';
export const TOO_MUCH = 'It has so many parts that drawing them could stop this page.';

/** The id a `<use>` names in this file; null for any other element, and for a name in another file. */
function usedId(element: Element): string | null {
  if (element.localName !== 'use') return null;
  const named = element.getAttribute('href') ?? element.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
  return named?.startsWith('#') ? named.slice(1) : null;
}

/** The first element of every id, as the browser finds them. */
function elementsById(root: Element): Map<string, Element> {
  const found = new Map<string, Element>();
  for (const element of root.querySelectorAll('[id]')) {
    if (!found.has(element.id)) found.set(element.id, element);
  }
  return found;
}

/** Whether an element with everything in it and named by it is more than DRAWN_MAX. */
function isTooMuch(root: Element): boolean {
  const byId = elementsById(root);
  const counted = new Map<Element, number>();
  // Every element after those in it and those it names, without calls in calls: a file can nest as deep as it likes.
  const waiting: Element[] = [root];
  const isOpen = new Set<Element>();
  while (waiting.length > 0) {
    const element = waiting.at(-1)!;
    const used = byId.get(usedId(element) ?? '');
    const parts = used === undefined ? [...element.children] : [...element.children, used];
    if (!isOpen.has(element)) {
      isOpen.add(element);
      // One that is open already names itself in a circle, which the browser does not draw.
      for (const part of parts) if (!counted.has(part) && !isOpen.has(part)) waiting.push(part);
      continue;
    }
    waiting.pop();
    const drawn = parts.reduce((sum, part) => sum + (counted.get(part) ?? 0), 1);
    if (drawn > DRAWN_MAX) return true;
    counted.set(element, drawn);
  }
  return false;
}

/** Fails with a `NotShown` for what is no SVG or would be too much to draw. */
export function checkDrawing(bytes: Uint8Array): void {
  const text = new TextDecoder(encodingOf(bytes)).decode(bytes);
  const root = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
  if (root.namespaceURI !== SVG || root.localName !== 'svg') throw new NotShown(DAMAGED);
  if (root.querySelector('parsererror') !== null) throw new NotShown(DAMAGED);
  if (isTooMuch(root)) throw new NotShown(TOO_MUCH);
}

/** By the first two bytes, as an XML file says it; UTF-8 without them. */
function encodingOf([first, second]: Uint8Array): string {
  if (first === 0xff && second === 0xfe) return 'utf-16le';
  if (first === 0xfe && second === 0xff) return 'utf-16be';
  return 'utf-8';
}
