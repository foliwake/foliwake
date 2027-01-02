// How much there is to draw. A `<use>` draws again what it names, and so do a mask, a pattern and a marker: a few lines
// that name one another can ask a browser for billions of shapes. So whatever an element names counts as a part of it,
// each time it is named. Only the names that elements have themselves are seen, not those a style sheet gives them.
import { SvgRefusal } from './refusal.js';
import { localName, unescapedCss } from './rules.js';
import type { SvgElement } from './scan.js';

/** What a browser draws at once without stopping the page; the viewer of drawings in the dashboard has the same. */
export const PARTS_MAX = 100_000;

interface Part {
  parts: Part[];
  /** The ids it names in this file. */
  names: string[];
}

const NAMED_IN_CSS = /url\([ \t\r\n\f]*(?:["'][ \t\r\n\f]*)?#([^"') \t\r\n\f]+)/gi;

/** An address names `a` as `#a` or as `#%61`. */
function decodedId(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

function namesIn({ attributes }: SvgElement): string[] {
  return [...attributes].flatMap(([name, value]) => {
    const address = value.trim();
    if (localName(name) === 'href') return address.startsWith('#') ? [decodedId(address.slice(1))] : [];
    if (!/[\\(]/.test(value)) return [];
    return [...unescapedCss(value).matchAll(NAMED_IN_CSS)].map(([, id]) => decodedId(id!));
  });
}

const tooMany = (): SvgRefusal => {
  const why = `it has more than ${PARTS_MAX} parts to draw, those that it repeats counted each time`;
  return new SvgRefusal(why, null, 'too-large');
};

export class SvgParts {
  private readonly root: Part = { parts: [], names: [] };
  private readonly open: Part[] = [this.root];
  private readonly byId = new Map<string, Part>();
  private count = 0;

  enter(element: SvgElement): void {
    this.count += 1;
    if (this.count > PARTS_MAX) throw tooMany();
    const part: Part = { parts: [], names: namesIn(element) };
    const id = element.attributes.get('id');
    // Of two elements with one id a browser takes the first.
    if (id !== undefined && !this.byId.has(id)) this.byId.set(id, part);
    this.open.at(-1)!.parts.push(part);
    this.open.push(part);
  }

  leave(): void {
    this.open.pop();
  }

  /** Once the whole file is read: fails when drawing it takes more than PARTS_MAX. */
  check(): void {
    const drawn = new Map<Part, number>();
    const isOpen = new Set<Part>();
    // Each part after those it holds or names, without calls in calls: names can lead to names without end.
    const waiting = [this.root];
    while (waiting.length > 0) {
      const part = waiting.at(-1)!;
      // Named more than once, and counted since.
      if (drawn.has(part)) {
        waiting.pop();
        continue;
      }
      const needed = this.neededBy(part);
      if (!isOpen.has(part)) {
        isOpen.add(part);
        // One that is open already names itself in a circle, which a browser does not draw.
        for (const each of needed) if (!drawn.has(each) && !isOpen.has(each)) waiting.push(each);
        continue;
      }
      waiting.pop();
      const sum = needed.reduce((all, each) => all + (drawn.get(each) ?? 0), 1);
      if (sum > PARTS_MAX) throw tooMany();
      drawn.set(part, sum);
    }
  }

  private neededBy({ parts, names }: Part): Part[] {
    if (names.length === 0) return parts;
    return [...parts, ...names.map((name) => this.byId.get(name)).filter((part) => part !== undefined)];
  }
}
