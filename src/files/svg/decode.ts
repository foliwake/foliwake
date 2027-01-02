// The text of an SVG file, in the one encoding that is taken. A browser goes by the byte order mark and the XML
// declaration, so a file that says another encoding than it is read in here could hold other text for the browser.
import { SvgRefusal } from './refusal.js';

const AS_UTF8 = 'Save it as UTF-8.';

/** What the first bytes say against a file that is no plain UTF-8 text; null when nothing. */
export function encodingProblem(head: Uint8Array): string | null {
  const [a, b] = head;
  if (a === 0x1f && b === 0x8b) return 'it is compressed (svgz). Save it as a plain SVG.';
  const isMarkedUtf16 = (a === 0xfe && b === 0xff) || (a === 0xff && b === 0xfe);
  const isBareUtf16 = head.length > 1 && (a === 0 || b === 0);
  return isMarkedUtf16 || isBareUtf16 ? `it is UTF-16 or UTF-32 text. ${AS_UTF8}` : null;
}

/** Encodings in which bytes below 128 are the characters of ASCII: what older drawing programs declare. */
const LIKE_ASCII: ReadonlySet<string> = new Set(['us-ascii', 'ascii', 'iso-8859-1', 'latin1', 'windows-1252']);

/** Why a text may not declare this encoding; null when it may. */
export function declaredProblem(encoding: string, text: string): string | null {
  const name = encoding.toLowerCase();
  if (name === 'utf-8' || (LIKE_ASCII.has(name) && !/[^\0-\x7f]/.test(text))) return null;
  return `it declares an encoding other than UTF-8. ${AS_UTF8}`;
}

/** With its byte order mark, which is for the parser; refused when it is not UTF-8. */
export function decodeSvg(bytes: Uint8Array): string {
  const problem = encodingProblem(bytes);
  if (problem !== null) throw new SvgRefusal(problem);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SvgRefusal(`it is not UTF-8 text. ${AS_UTF8}`);
  }
}
