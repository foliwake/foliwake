// A strict reader of the small XML documents S3 answers with (a completion result, an error): exactly one root element,
// every tag closed in order, no comments, CDATA or processing instructions inside, no stray `<` or `>` in text. It
// reads the root's name and the text of its direct children; anything else makes the document unreadable (null), and
// the caller treats the answer as unknown. Not a general XML parser: only what these answers contain.

/**
 * A document's root name and its direct child elements, by name (each name once): the child's text, or null when it
 * holds markup (a caller that wants text from it gets none).
 */
export interface XmlDocument {
  root: string;
  children: Map<string, string | null>;
}

/** The XML declaration and the whitespace S3 may send before the body while it works. */
const PROLOG = /^\s*(?:<\?xml[^<>]*\?>\s*)?/;
const TAG = /<(\/?)([A-Za-z][\w.-]*)(?:\s[^<>]*?)?(\/?)>/g;

const unescapeXml = (value: string): string =>
  value
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** What the walk over the tags keeps. */
interface Walk {
  stack: string[];
  root: string | null;
  children: Map<string, string | null>;
  childStart: number;
  ended: boolean;
}

// One tag: opened, closed (it must close the innermost open element) or self-closed.
function step(walk: Walk, match: RegExpExecArray, body: string): boolean {
  const [whole, closing, name, selfClosing] = match as unknown as [string, string, string, string];
  if (walk.ended) return false; // a second root
  if (closing) {
    if (walk.stack.pop() !== name) return false;
    if (walk.stack.length === 1) return keepChild(walk, name, body.slice(walk.childStart, match.index));
    walk.ended = walk.stack.length === 0;
    return true;
  }
  if (walk.stack.length === 0) walk.root = name;
  if (walk.stack.length === 1) walk.childStart = match.index + whole.length;
  if (!selfClosing) walk.stack.push(name);
  else if (walk.stack.length === 0)
    walk.ended = true; // a root that is one empty element
  else if (walk.stack.length === 1) return keepChild(walk, name, ''); // an empty child counts as one too
  return true;
}

// A direct child of the root: its text, when it holds no markup. A name twice makes the document unreadable: which
// one would count is unclear.
function keepChild(walk: Walk, name: string, text: string): boolean {
  if (walk.children.has(name)) return false;
  walk.children.set(name, text.includes('<') ? null : unescapeXml(text));
  return true;
}

const isPlainText = (text: string): boolean => !/[<>]/.test(text);

/** The document, or null when it is not one well-formed element of the kind S3 sends. */
export function readXml(text: string): XmlDocument | null {
  const body = text.replace(PROLOG, '').trimEnd();
  if (/<!|<\?/.test(body)) return null;
  const walk: Walk = { stack: [], root: null, children: new Map(), childStart: 0, ended: false };
  let at = 0;
  for (const match of body.matchAll(TAG)) {
    const before = body.slice(at, match.index);
    const isOutsideRoot = walk.root === null || walk.ended;
    if ((isOutsideRoot && before.trim() !== '') || !isPlainText(before) || !step(walk, match, body)) return null;
    at = match.index + match[0].length;
  }
  const isWhole = walk.ended && walk.stack.length === 0 && at === body.length;
  return isWhole && walk.root !== null ? { root: walk.root, children: walk.children } : null;
}
