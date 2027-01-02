// How much there is to draw. A `<use>` draws again what it names, and so do a mask, a pattern and a marker: a few lines
// that name one another can ask a browser for billions of shapes. So whatever an element names counts as a part of it,
// each time it is named. Only the names that elements have themselves are seen, not those a style sheet gives them.
import { SvgRefusal } from './refusal.js';
import { isStyling, unescapedCss } from './rules.js';
import type { XmlAttribute, XmlElement } from './xml.js';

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

const XLINK = 'http://www.w3.org/1999/xlink';

/** The address an element goes by: `xlink:href` is for older browsers, and counts for nothing beside `href`. */
function addressOf(attributes: XmlAttribute[]): string {
  const addresses = attributes.filter(({ local }) => local === 'href');
  const address = addresses.find(({ uri }) => uri === '') ?? addresses.find(({ uri }) => uri === XLINK);
  return address?.value.trim() ?? '';
}

function namedInCss({ value }: XmlAttribute): string[] {
  if (!/[\\(]/.test(value)) return [];
  return [...unescapedCss(value).matchAll(NAMED_IN_CSS)].map(([, id]) => decodedId(id!));
}

function namesIn({ attributes }: XmlElement): string[] {
  const address = addressOf(attributes);
  const named = address.startsWith('#') ? [decodedId(address.slice(1))] : [];
  return [...named, ...attributes.filter(isStyling).flatMap(namedInCss)];
}

const tooMany = (): SvgRefusal => {
  const why = `it has more than ${PARTS_MAX} parts to draw, those that it repeats counted each time`;
  return new SvgRefusal(why, null, 'too-large');
};

export class SvgParts {
  private root: Part | null = null;
  private readonly open: Part[] = [];
  private readonly byId = new Map<string, Part>();
  private count = 0;

  enter(element: XmlElement): void {
    this.count += 1;
    if (this.count > PARTS_MAX) throw tooMany();
    const part: Part = { parts: [], names: namesIn(element) };
    const id = element.attributes.find(({ name }) => name === 'id')?.value;
    // Of two elements with one id a browser takes the first.
    if (id !== undefined && !this.byId.has(id)) this.byId.set(id, part);
    this.root ??= part;
    this.open.at(-1)?.parts.push(part);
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
    const waiting = this.root === null ? [] : [this.root];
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
