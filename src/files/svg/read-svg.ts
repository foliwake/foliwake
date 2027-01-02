// An SVG as a picture of Media: taken as its author saved it, or refused with the line that is in the way
// (docs/contracts/media-catalog.md §8.3). Nothing is taken out of a file and nothing is drawn here: the size is read
// from its text. An upload asks this on a check thread, and every build that shows the picture asks it again.
import { SVG_MAX_BYTES, megabytes } from '../limits.js';
import { type SvgText, decodeSvg } from './decode.js';
import { SvgParts } from './parts.js';
import { SvgRefusal } from './refusal.js';
import { attributeProblem, cssProblem, elementProblem, localName } from './rules.js';
import { type SvgElement, type SvgReader, lineAt, scanSvg } from './scan.js';
import { type SvgSize, sizeOfSvg } from './size.js';

const SVG = 'http://www.w3.org/2000/svg';

const NO_SIZE = 'its svg element gives no size. Give it a viewBox, or a width and a height';

/** Whether the element is the `svg` of the SVG namespace: what a browser needs to draw the file at all. */
function isSvg({ name, attributes }: SvgElement): boolean {
  const prefix = name.endsWith(':svg') ? name.slice(0, -':svg'.length) : null;
  if (prefix === null && name !== 'svg') return false;
  return attributes.get(prefix === null ? 'xmlns' : `xmlns:${prefix}`) === SVG;
}

class PictureReader implements SvgReader {
  size: SvgSize | null = null;
  readonly parts = new SvgParts();
  private depth = 0;
  /** The style sheet being read: a comment in it cuts its text, and a browser puts the pieces together. */
  private style: { text: string; depth: number; at: number } | null = null;

  constructor(private readonly source: string) {}

  open(element: SvgElement): void {
    const { name, attributes, at } = element;
    if (this.depth === 0) this.root(element);
    this.depth += 1;
    this.refuseFor(elementProblem(name), at);
    for (const [attribute, value] of attributes) this.refuseFor(attributeProblem(attribute, value), at);
    if (localName(name) === 'style' && this.style === null) this.style = { text: '', depth: this.depth, at };
    this.parts.enter(element);
  }

  text(text: string): void {
    if (this.style !== null) this.style.text += text;
  }

  close(): void {
    if (this.style?.depth === this.depth) {
      this.refuseFor(cssProblem(this.style.text), this.style.at);
      this.style = null;
    }
    this.depth -= 1;
    this.parts.leave();
  }

  private root(element: SvgElement): void {
    const isOne = isSvg(element);
    this.refuseFor(isOne ? null : 'it is no SVG: its outer element is not svg in the namespace of SVG', element.at);
    this.size = sizeOfSvg(element.attributes);
    this.refuseFor(this.size === null ? NO_SIZE : null, element.at);
  }

  private refuseFor(why: string | null, at: number): void {
    if (why !== null) throw new SvgRefusal(why, lineAt(this.source, at));
  }
}

function sizeIn(text: SvgText): SvgSize {
  const reader = new PictureReader(text.text);
  scanSvg(text, reader);
  reader.parts.check();
  return reader.size!; // a document without its outer element was refused
}

/** Why a file of this size is not read at all; null when it is. */
export const svgSizeProblem = (bytes: number): string | null =>
  bytes > SVG_MAX_BYTES ? `it is ${megabytes(bytes)}; an SVG picture is at most ${megabytes(SVG_MAX_BYTES)}` : null;

/** The width and height of an SVG that may be a picture; fails with an `SvgRefusal`. */
export function readSvg(bytes: Uint8Array): SvgSize {
  const tooLarge = svgSizeProblem(bytes.length);
  if (tooLarge !== null) throw new SvgRefusal(tooLarge, null, 'too-large');
  return sizeIn(decodeSvg(bytes));
}
