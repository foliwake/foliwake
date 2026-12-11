// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// Walks the parse5 tree into the positioned tree of html-types.ts and records which source tags it
// accounts for. Every repair the parser made (moved content, implied or unclosed elements, raw-text
// and foreign elements, too deep nesting) stops the walk with a problem (html.ts, rules 3–7).
import type { ElementNode, HtmlNode, HtmlProblem, Loc, P5Node, Position } from './html-types.js';

const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);
const REFUSED = new Set([
  'script',
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
  'plaintext',
  'template',
  'svg',
  'math',
  'object',
]);
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const TABLE_PARTS = new Set(['tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'colgroup']);
/** Far beyond what an editor produces (nested lists, quotes), far below the stack of the recursive readers. */
const MAX_NESTING_DEPTH = 100;

/** Source range of a parent's content (null: the whole value). */
type Range = { from: number; to: number } | null;
type NodeLoc = NonNullable<P5Node['sourceCodeLocation']>;

/** What a walk found: the source start and end tags in the tree, comments, and the first problem. */
export type TreeWalk = {
  startTags: Map<number, string>;
  endTags: Set<number>;
  comments: number;
  cursor: number;
  problem: HtmlProblem | null;
};

export const newTreeWalk = (): TreeWalk => ({
  startTags: new Map(),
  endTags: new Set(),
  comments: 0,
  cursor: -1,
  problem: null,
});

/** Records the walk's first problem; later ones are ignored. */
function stop(walk: TreeWalk, message: string, at: Position): void {
  walk.problem ??= { code: 'DRUPAL_HTML_MALFORMED', message, line: at.line, column: at.column };
}

const attributesOf = (node: P5Node): Array<[string, string]> =>
  (node.attrs ?? []).map((a): [string, string] => [a.name, a.value]);

/**
 * Nothing may be moved by the parser (foster parenting, adoption agency): every located node
 * comes after the previous one and lies inside its parent's source range.
 */
function checkPlacement(walk: TreeWalk, loc: Loc, at: Position, range: Range): void {
  if (loc.startOffset < walk.cursor || (range && (loc.startOffset < range.from || loc.endOffset > range.to))) {
    const where = `line ${at.line}, column ${at.column}`;
    const message =
      `content at ${where} was moved by the HTML parser (misplaced table content or misnested tags); ` +
      'write the elements in a valid order';
    stop(walk, message, at);
  }
  walk.cursor = Math.max(walk.cursor, loc.startOffset);
}

/** The problem of an element the walk refuses before looking at its tags, or null. */
function refusal(node: P5Node, name: string, at: Position, depth: number): string | null {
  if (depth > MAX_NESTING_DEPTH) {
    const where = `line ${at.line}, column ${at.column}`;
    return `<${name}> at ${where} is nested more than ${MAX_NESTING_DEPTH} levels deep; flatten the structure`;
  }
  if (node.namespaceURI !== undefined && node.namespaceURI !== HTML_NS) {
    return `<${name}> (foreign SVG/MathML content) is not allowed in a field value`;
  }
  if (REFUSED.has(name)) return `<${name}> is not allowed in a field value`;
  return null;
}

/**
 * Table parts the parser implies inside a written <table> (<tbody>, <tr>) are kept as they are:
 * the <table> is refused by the converter's allowlist anyway, with a clearer message.
 */
function impliedTablePart(
  walk: TreeWalk,
  node: P5Node,
  name: string,
  loc: NodeLoc | null,
  at: Position,
  range: Range,
  depth: number,
): ElementNode {
  if (loc?.startTag) walk.startTags.set(loc.startTag.startOffset, name);
  if (loc?.endTag) walk.endTags.add(loc.endTag.startOffset);
  const attrs = attributesOf(node);
  const children = convertNodes(walk, node.childNodes ?? [], at, range, depth + 1);
  return { type: 'element', name, attrs, children, line: at.line, column: at.column };
}

/** One element of the tree, or null after a recorded problem. */
function convertElement(
  walk: TreeWalk,
  node: P5Node,
  loc: NodeLoc | null,
  at: Position,
  range: Range,
  depth: number,
): ElementNode | null {
  const name = (node.tagName ?? node.nodeName).toLowerCase();
  const refused = refusal(node, name, at, depth);
  if (refused !== null) {
    stop(walk, refused, at);
    return null;
  }
  const inner = loc?.startTag && loc.endTag ? { from: loc.startTag.endOffset, to: loc.endTag.startOffset } : range;
  if (TABLE_PARTS.has(name) && (!loc || !loc.startTag || !loc.endTag)) {
    return impliedTablePart(walk, node, name, loc, at, range, depth);
  }
  if (!loc || !loc.startTag) {
    const message =
      `<${name}> was created by the HTML parser, not written in the source (misnested or implied tags near ` +
      `line ${at.line}); elements must be written and closed explicitly, in order`;
    stop(walk, message, at);
    return null;
  }
  walk.startTags.set(loc.startTag.startOffset, name);
  if (!VOID.has(name)) {
    if (!loc.endTag) {
      const message =
        `<${name}> (line ${at.line}, column ${at.column}) has no end tag </${name}>; ` +
        'elements must be closed explicitly, in order';
      stop(walk, message, at);
      return null;
    }
    walk.endTags.add(loc.endTag.startOffset);
  }
  const attrs = attributesOf(node);
  const children = convertNodes(walk, node.childNodes ?? [], at, inner, depth + 1);
  return { type: 'element', name, attrs, children, line: at.line, column: at.column };
}

/**
 * The nodes of `list` as positioned nodes. `parentAt`: the position of nodes without a location;
 * `range`: source range of the parent's content (null: the whole value); `depth`: nesting level of
 * the elements in `list` (1: the value's top level).
 */
export function convertNodes(
  walk: TreeWalk,
  list: P5Node[],
  parentAt: Position,
  range: Range,
  depth: number,
): HtmlNode[] {
  const out: HtmlNode[] = [];
  for (const node of list) {
    const loc = node.sourceCodeLocation ?? null;
    const at = loc ? { line: loc.startLine, column: loc.startCol } : parentAt;
    if (loc) checkPlacement(walk, loc, at, range);
    if (node.nodeName === '#comment') {
      walk.comments += 1;
      continue;
    }
    if (node.nodeName === '#text') {
      out.push({ type: 'text', value: node.value ?? '', line: at.line, column: at.column });
      continue;
    }
    const element = convertElement(walk, node, loc, at, range, depth);
    if (element !== null) out.push(element);
  }
  return out;
}
