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

const SPACE = '[ \\t\\r\\n]';
const IS = `${SPACE}*=${SPACE}*`;
const ENCODING = `${SPACE}+encoding${IS}(?:"([\\w.-]+)"|'([\\w.-]+)')`;
const STANDALONE = `${SPACE}+standalone${IS}(?:"(?:yes|no)"|'(?:yes|no)')`;
const DECLARATION = new RegExp(
  `^<\\?xml${SPACE}+version${IS}(?:"1\\.0"|'1\\.0')(?:${ENCODING})?(?:${STANDALONE})?${SPACE}*\\?>`,
);
const BEGINS_DECLARATION = new RegExp(`^<\\?xml${SPACE}`);

/** Encodings in which bytes below 128 are the characters of ASCII: what older drawing programs declare. */
const LIKE_ASCII: ReadonlySet<string> = new Set(['us-ascii', 'ascii', 'iso-8859-1', 'latin1', 'windows-1252']);

const isAscii = (bytes: Uint8Array): boolean => bytes.every((byte) => byte < 0x80);

/** Where the text begins after its XML declaration, which has to say what the bytes are. */
function endOfDeclaration(text: string, bytes: Uint8Array): number {
  if (!BEGINS_DECLARATION.test(text)) return 0;
  const match = DECLARATION.exec(text);
  if (match === null) throw new SvgRefusal('its XML declaration is not one of XML 1.0', 1);
  const encoding = (match[1] ?? match[2] ?? 'utf-8').toLowerCase();
  if (encoding !== 'utf-8' && !(LIKE_ASCII.has(encoding) && isAscii(bytes))) {
    throw new SvgRefusal(`it declares an encoding other than UTF-8. ${AS_UTF8}`, 1);
  }
  return match[0].length;
}

/** The text of a file, and where its document begins. */
export interface SvgText {
  text: string;
  from: number;
}

/** Without a byte order mark; refused when it is not UTF-8, or says that it is not. */
export function decodeSvg(bytes: Uint8Array): SvgText {
  const problem = encodingProblem(bytes);
  if (problem !== null) throw new SvgRefusal(problem);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new SvgRefusal(`it is not UTF-8 text. ${AS_UTF8}`);
  }
  return { text, from: endOfDeclaration(text, bytes) };
}
