// An SVG as a picture of Media: taken as its author saved it, or refused with the line that is in the way
// (docs/contracts/media-catalog.md §8.3). Nothing is taken out of a file and nothing is drawn here: the size is read
// from its text. An upload asks this on a check thread, and every build that shows the picture asks it again.
import { SVG_MAX_BYTES, megabytes } from '../limits.js';
import { decodeSvg } from './decode.js';
import { SvgParts } from './parts.js';
import { SvgRefusal } from './refusal.js';
import { attributeProblem, cssProblem, elementProblem } from './rules.js';
import { type SvgSize, sizeOfSvg } from './size.js';
import { type XmlAttribute, type XmlElement, type XmlReader, lineAt, readXml } from './xml.js';

const SVG = 'http://www.w3.org/2000/svg';

const NO_SVG = 'it is no SVG: its outer element is not svg in the namespace of SVG';
const NO_SIZE = 'its svg element gives no size. Give it a viewBox, or a width and a height';

/** Deeper than any drawing program writes, and as deep as a browser's own parser may go. */
const DEPTH_MAX = 256;

/** A style sheet being read: a comment in it cuts its text, and a browser puts the pieces together. */
interface StyleSheet {
  depth: number;
  css: string;
  /** Where each piece begins in `css`, and where it ends in the document. */
  pieces: { from: number; end: number }[];
}

class PictureReader implements XmlReader {
  size: SvgSize | null = null;
  readonly parts = new SvgParts();
  private depth = 0;
  private style: StyleSheet | null = null;

  constructor(private readonly source: string) {}

  open(element: XmlElement): void {
    const { local, attributes, at } = element;
    if (this.depth === 0) this.root(element);
    this.depth += 1;
    if (this.depth > DEPTH_MAX) this.tooDeep(at);
    this.refuseFor(elementProblem(local), at);
    for (const attribute of attributes) this.refuseFor(attributeProblem(attribute), attribute);
    if (local.toLowerCase() === 'style') this.style ??= { depth: this.depth, css: '', pieces: [] };
    this.parts.enter(element);
  }

  text(text: string, end: number): void {
    if (this.style === null) return;
    this.style.pieces.push({ from: this.style.css.length, end });
    this.style.css += text;
  }

  close(): void {
    if (this.style?.depth === this.depth) {
      this.checkStyle(this.style);
      this.style = null;
    }
    this.depth -= 1;
    this.parts.leave();
  }

  private root({ local, uri, attributes, at }: XmlElement): void {
    this.refuseFor(local === 'svg' && uri === SVG ? null : NO_SVG, at);
    this.size = sizeOfSvg(new Map(attributes.map(({ name, value }) => [name, value])));
    this.refuseFor(this.size === null ? NO_SIZE : null, at);
  }

  private tooDeep(at: number): never {
    const why = `it nests more than ${DEPTH_MAX} elements in each other`;
    throw new SvgRefusal(why, lineAt(this.source, at), 'too-large');
  }

  private checkStyle({ css, pieces }: StyleSheet): void {
    const problem = cssProblem(css);
    if (problem === null) return;
    const index = pieces.findLastIndex(({ from }) => from <= problem.at);
    const { end } = pieces[index]!;
    const linesAfter = lineAt(css.slice(problem.at, pieces[index + 1]?.from), Infinity) - 1;
    throw new SvgRefusal(problem.why, lineAt(this.source, end) - linesAfter);
  }

  /** `where`: a place in the text, or the attribute that is in the way. */
  private refuseFor(why: string | null, where: number | XmlAttribute): void {
    if (why === null) return;
    const at = typeof where === 'number' ? where : this.beginOf(where);
    throw new SvgRefusal(why, lineAt(this.source, at));
  }

  /** Where the value of an attribute begins: at the quote that also ends it, and that it cannot hold. */
  private beginOf({ end }: XmlAttribute): number {
    return this.source.lastIndexOf(this.source[end - 1]!, end - 2);
  }
}

function sizeIn(text: string): SvgSize {
  const reader = new PictureReader(text);
  readXml(text, reader);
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
