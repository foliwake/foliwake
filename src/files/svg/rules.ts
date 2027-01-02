// What an SVG that pages show may not hold: anything a browser could run, change by itself or fetch. An <img> does none
// of that, and every responder sends the file with a sandbox policy; these rules keep it out of the stored bytes too,
// wherever they end up. Names are compared without their prefix and in any letters, so no spelling passes by them.
import { quoted } from './refusal.js';
import type { XmlAttribute } from './xml.js';

const XHTML = 'http://www.w3.org/1999/xhtml';
const XMLNS = 'http://www.w3.org/2000/xmlns/';

const ANIMATION = 'an animation, and a picture is a still one';
const SCRIPT = 'a script';

const REFUSED_ELEMENTS: ReadonlyMap<string, string> = new Map([
  ['script', SCRIPT],
  ['handler', SCRIPT],
  ['listener', SCRIPT],
  ['foreignobject', 'a part that is no SVG (foreignObject)'],
  ['animate', ANIMATION],
  ['animatecolor', ANIMATION],
  ['animatemotion', ANIMATION],
  ['animatetransform', ANIMATION],
  ['discard', ANIMATION],
  ['set', ANIMATION],
]);

/** Why an element is refused, by its name without a prefix; null when it is not. */
export function elementProblem(local: string): string | null {
  const what = REFUSED_ELEMENTS.get(local.toLowerCase());
  return what === undefined ? null : `it has ${what}`;
}

/** A part of the same file, or a picture of pixels inside it. */
const OWN_ADDRESS = /^(?:#|data:image\/(?:png|jpe?g|gif|webp|avif)[;,])/i;
const EMBEDDED_FONT = /^data:(?:font\/|application\/(?:x-)?font-|application\/octet-stream[;,])/i;

const outside = (address: string): string => `it names something outside the file: ${quoted(address.trim())}`;

const CSS_ESCAPE = /\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\r\n\f])?|([^0-9a-f\r\n\f]))/gi;

function characterOfEscape(hex: string | undefined, character: string | undefined): string {
  if (hex === undefined) return character ?? '';
  const code = Number.parseInt(hex, 16);
  return code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
}

/** CSS with its escapes resolved: `\75rl(` is `url(` to a browser. */
export const unescapedCss = (css: string): string =>
  css.replace(CSS_ESCAPE, (_, hex?: string, character?: string) => characterOfEscape(hex, character));

const CSS_URL = /url\([ \t\r\n\f]*(?:["'][ \t\r\n\f]*)?/gi;
/** What names an address without `url(`, and what moves. */
const CSS_REFUSED: readonly (readonly [RegExp, string])[] = [
  [/@import/i, 'it loads a style sheet (@import)'],
  [/@(?:-\w+-)?keyframes/i, `it has ${ANIMATION}`],
  [/image-set\(/i, 'it names pictures with image-set()'],
  [/(?<![\w-])(?:image|src)\(/i, 'it names a file with image() or src()'],
];

/** An address is short, or a picture or font whose first characters say what it is. */
const ADDRESS_SHOWN = 80;

export interface CssProblem {
  why: string;
  /** Where in the CSS, as it is written. */
  at: number;
}

/** The place in CSS of a place in the same CSS with its escapes resolved. */
function placeWritten(css: string, place: number): number {
  let shorter = 0;
  for (const { index, 0: escape, 1: hex, 2: character } of css.matchAll(CSS_ESCAPE)) {
    if (index - shorter >= place) break;
    shorter += escape.length - characterOfEscape(hex, character).length;
  }
  return place + shorter;
}

/** What is wrong in CSS without escapes, and where. */
function problemIn(text: string): CssProblem | null {
  for (const [pattern, why] of CSS_REFUSED) {
    const at = text.search(pattern);
    if (at !== -1) return { why, at };
  }
  for (const { index, 0: before } of text.matchAll(CSS_URL)) {
    const from = index + before.length;
    const address = text.slice(from, from + ADDRESS_SHOWN);
    const isInside = OWN_ADDRESS.test(address) || EMBEDDED_FONT.test(address);
    if (!isInside) return { why: outside(address.split(/["')]/)[0]!), at: index };
  }
  return null;
}

/** Why CSS is refused, be it a style sheet or the value of an attribute. Comments count too: none hides an address. */
export function cssProblem(css: string): CssProblem | null {
  if (!/[\\@(]/.test(css)) return null;
  const problem = problemIn(unescapedCss(css));
  return problem && { ...problem, at: placeWritten(css, problem.at) };
}

/** Attributes that only describe. Those of other namespaces do too, such as the labels of a drawing program. */
const DESCRIBES = /^(?:aria-.*|data-.*|id|class|role|lang|title)$/s;

/** Whether a browser may read the value as CSS: `style`, and the attributes that set one property, such as `fill`. */
export const isStyling = ({ name, uri }: XmlAttribute): boolean => uri === '' && !DESCRIBES.test(name);

/** Why an attribute is refused; null when it is not. */
export function attributeProblem(attribute: XmlAttribute): string | null {
  const { name, value } = attribute;
  const local = attribute.local.toLowerCase();
  if (attribute.uri === XMLNS || name === 'xmlns') {
    return value.toLowerCase() === XHTML ? 'it has parts of a web page (XHTML)' : null;
  }
  if (local.startsWith('on')) return `it has ${SCRIPT} (${name})`;
  if (name === 'xml:base') return 'it names another place for its addresses (xml:base)';
  if (local === 'href' || local === 'src') return OWN_ADDRESS.test(value.trim()) ? null : outside(value);
  return isStyling(attribute) ? (cssProblem(value)?.why ?? null) : null;
}
