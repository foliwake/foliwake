// TEMPORARY: part of the isolated conversion behind ../convert-temporary.js.
//
// Reads one Drupal `basic_html` field value (the stored CKEditor 5 output,
// not the rendered `processed` value) with parse5 7.3.0 — the WHATWG
// HTML parser — and returns a small positioned tree for the converter.
//
// parse5 always produces a tree: it silently repairs markup (implied end
// tags, misnested formatting reopened by the adoption agency, stray end tags
// and DOCTYPEs dropped, duplicate attributes dropped). A repair can change
// what the author wrote, so every repair is refused here (DR-9: no silent
// loss, the page becomes an error with a position):
// 1. every parse error parse5 reports (tokenizer level: entities, attribute
//    quoting, NUL, CDATA, unterminated comments/tags, …);
// 2. a DOCTYPE token in the value (found by the tokenizer, so "<!DOCTYPE" inside a
//    comment or an attribute value is not one);
// 3. an element the parser created without a start tag in the source
//    (implied <tbody>, a formatting element reopened after misnesting);
// 4. a non-void element without its own end tag (`<p>a<p>b`, `<li>`
//    without `</li>`, an element left open by misnesting);
// 5. a start or end tag the author wrote that is not in the tree (a <tr>
//    outside a table, <body>/<html> wrappers, stray `</em>`), found by
//    comparing the tokenizer's own tags with the tree's source locations;
// 5b. content the parser moved (foster parenting, adoption agency): every
//    node must follow the previous one and lie inside its parent's range;
// 6. raw-text and foreign elements (script, style, iframe, svg, …);
// 7. elements nested deeper than MAX_NESTING_DEPTH: the readers walk the tree
//    recursively, and a body of thousands of nested tags would overflow the stack.
// HTML comments are skipped and counted (not visible content).

import { Tokenizer, parseFragment as parse5Fragment } from 'parse5';

/**
 * @typedef {{ line: number, column: number }} Position
 * @typedef {{ type: 'text', value: string } & Position} TextNode
 * @typedef {{ type: 'element', name: string, attrs: Array<[string, string]>, children: HtmlNode[] } & Position} ElementNode
 * @typedef {TextNode | ElementNode} HtmlNode
 * @typedef {{ code: 'DRUPAL_HTML_MALFORMED', message: string } & Position} HtmlProblem
 * @typedef {{ ok: true, children: HtmlNode[], comments: number } | { ok: false, problem: HtmlProblem }} HtmlParse
 * @typedef {{ startLine: number, startCol: number, startOffset: number, endOffset: number }} Loc
 * @typedef {{ nodeName: string, tagName?: string, value?: string, data?: string, attrs?: Array<{ name: string, value: string }>, childNodes?: P5Node[], namespaceURI?: string, sourceCodeLocation?: (Loc & { startTag?: Loc, endTag?: Loc, attrs?: Record<string, Loc> }) | null }} P5Node
 */

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const REFUSED = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext', 'template', 'svg', 'math', 'object']);
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const TABLE_PARTS = new Set(['tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'colgroup']);
/** Far beyond what an editor produces (nested lists, quotes), far below the stack of the recursive readers. */
const MAX_NESTING_DEPTH = 100;

/** Readable texts for the parse5 error codes an editor value can plausibly contain. */
const PARSE_ERRORS = /** @type {Record<string, string>} */ ({
  'unknown-named-character-reference': 'an unknown character reference (write the character itself or &amp;)',
  'missing-semicolon-after-character-reference': 'a character reference without its ";"',
  'null-character-reference': 'a character reference to NUL',
  'unexpected-null-character': 'a NUL character',
  'duplicate-attribute': 'an attribute written twice',
  'missing-whitespace-between-attributes': 'attributes not separated by spaces',
  'unexpected-character-in-unquoted-attribute-value': 'an unquoted attribute value with a quote, "<", "=" or "`"',
  'eof-in-tag': 'a tag that is never closed with ">"',
  'eof-in-comment': 'an HTML comment that is never closed',
  'cdata-in-html-content': 'a CDATA section',
  'incorrectly-opened-comment': 'a "<!" that is not a comment',
  'invalid-first-character-of-tag-name': 'a "<" that does not start a tag (write &lt;)',
  'non-void-html-element-start-tag-with-trailing-solidus': 'a self-closing tag on an element that needs an end tag',
});

/**
 * Parses one field value; see the module comment.
 * @param {string} input
 * @returns {HtmlParse}
 */
export function parseFragment(input) {
  /** @type {Array<{ code: string, line: number, column: number }>} */
  const errors = [];
  const fragment = /** @type {P5Node} */ (
    /** @type {unknown} */ (parse5Fragment(input, { sourceCodeLocationInfo: true, onParseError: (e) => void errors.push({ code: e.code, line: e.startLine, column: e.startCol }) }))
  );
  const fail = (/** @type {string} */ message, /** @type {Position} */ at) => /** @type {HtmlParse} */ ({ ok: false, problem: { code: 'DRUPAL_HTML_MALFORMED', message, line: at.line, column: at.column } });
  const first = errors[0];
  if (first) return fail(`the HTML parser reports ${PARSE_ERRORS[first.code] ?? `a parse error (${first.code})`} at line ${first.line}, column ${first.column}`, first);

  // The source's own tokens (the tokenizer alone, without tree construction): what the author wrote.
  const source = tokensOf(input);
  const doctype = source.doctypes[0];
  if (doctype) return fail('a DOCTYPE declaration is not allowed in a field value', doctype);

  // The tree: which source start and end tags it accounts for, in which order and nesting.
  /** @type {Map<number, string>} */
  const startTags = new Map();
  /** @type {Set<number>} */
  const endTags = new Set();
  let comments = 0;
  let cursor = -1;
  /** @type {HtmlProblem | null} */
  let problem = null;
  const stop = (/** @type {string} */ message, /** @type {Position} */ at) => {
    problem ??= { code: 'DRUPAL_HTML_MALFORMED', message, line: at.line, column: at.column };
  };

  /**
   * @param {P5Node[]} list
   * @param {Position} parentAt
   * @param {{ from: number, to: number } | null} range source range of the parent's content (null: the whole value)
   * @param {number} depth nesting level of the elements in `list` (1: the value's top level)
   * @returns {HtmlNode[]}
   */
  const convert = (list, parentAt, range, depth) => {
    /** @type {HtmlNode[]} */
    const out = [];
    for (const node of list) {
      const loc = node.sourceCodeLocation ?? null;
      const at = loc ? { line: loc.startLine, column: loc.startCol } : parentAt;
      // Nothing may be moved by the parser (foster parenting, adoption agency): every located node
      // comes after the previous one and lies inside its parent's source range.
      if (loc) {
        if (loc.startOffset < cursor || (range && (loc.startOffset < range.from || loc.endOffset > range.to))) {
          stop(`content at line ${at.line}, column ${at.column} was moved by the HTML parser (misplaced table content or misnested tags); write the elements in a valid order`, at);
        }
        cursor = Math.max(cursor, loc.startOffset);
      }
      if (node.nodeName === '#comment') {
        comments += 1;
        continue;
      }
      if (node.nodeName === '#text') {
        out.push({ type: 'text', value: node.value ?? '', line: at.line, column: at.column });
        continue;
      }
      const name = (node.tagName ?? node.nodeName).toLowerCase();
      if (depth > MAX_NESTING_DEPTH) {
        stop(`<${name}> at line ${at.line}, column ${at.column} is nested more than ${MAX_NESTING_DEPTH} levels deep; flatten the structure`, at);
        continue;
      }
      if (node.namespaceURI !== undefined && node.namespaceURI !== HTML_NS) {
        stop(`<${name}> (foreign SVG/MathML content) is not allowed in a field value`, at);
        continue;
      }
      if (REFUSED.has(name)) {
        stop(`<${name}> is not allowed in a field value`, at);
        continue;
      }
      const inner = loc?.startTag && loc.endTag ? { from: loc.startTag.endOffset, to: loc.endTag.startOffset } : range;
      // Table parts the parser implies inside a written <table> (<tbody>, <tr>) are kept as they are:
      // the <table> is refused by the converter's allowlist anyway, with a clearer message.
      if (TABLE_PARTS.has(name) && (!loc || !loc.startTag || !loc.endTag)) {
        if (loc?.startTag) startTags.set(loc.startTag.startOffset, name);
        if (loc?.endTag) endTags.add(loc.endTag.startOffset);
        out.push({ type: 'element', name, attrs: (node.attrs ?? []).map((a) => [a.name, a.value]), children: convert(node.childNodes ?? [], at, range, depth + 1), line: at.line, column: at.column });
        continue;
      }
      if (!loc || !loc.startTag) {
        stop(`<${name}> was created by the HTML parser, not written in the source (misnested or implied tags near line ${at.line}); elements must be written and closed explicitly, in order`, at);
        continue;
      }
      startTags.set(loc.startTag.startOffset, name);
      if (!VOID.has(name)) {
        if (!loc.endTag) {
          stop(`<${name}> (line ${at.line}, column ${at.column}) has no end tag </${name}>; elements must be closed explicitly, in order`, at);
          continue;
        }
        endTags.add(loc.endTag.startOffset);
      }
      /** @type {Array<[string, string]>} */
      const attrs = (node.attrs ?? []).map((a) => [a.name, a.value]);
      out.push({ type: 'element', name, attrs, children: convert(node.childNodes ?? [], at, inner, depth + 1), line: at.line, column: at.column });
    }
    return out;
  };
  const children = convert(fragment.childNodes ?? [], { line: 1, column: 1 }, null, 1);
  if (problem) return { ok: false, problem };

  // Every tag the author wrote must be in the tree: start tags the parser discards (a <tr> outside a
  // table, <body>/<html> wrappers, a nested <form>, …) and end tags that close nothing are errors.
  for (const tag of source.starts) {
    if (startTags.get(tag.offset) === tag.name) continue;
    return fail(`the start tag <${tag.name}> at line ${tag.line}, column ${tag.column} was discarded by the HTML parser (for example a table part outside a table, or a <body>/<html> wrapper); it is not allowed here`, tag);
  }
  for (const tag of source.ends) {
    if (endTags.has(tag.offset)) continue;
    return fail(`the end tag </${tag.name}> at line ${tag.line}, column ${tag.column} closes no open element (stray or misnested end tag)`, tag);
  }
  return { ok: true, children, comments };
}

/**
 * The tags and declarations of a value as the tokenizer alone sees them (no tree construction):
 * start tags, end tags and DOCTYPEs with their source positions. Comments, attribute values and
 * character references are lexical context, so "<!DOCTYPE" inside them is no declaration.
 * @param {string} input
 */
function tokensOf(input) {
  /** @typedef {{ name: string, offset: number, line: number, column: number }} SourceTag */
  /** @type {{ starts: SourceTag[], ends: SourceTag[], doctypes: Position[] }} */
  const out = { starts: [], ends: [], doctypes: [] };
  /** @param {{ tagName?: string, location: { startOffset: number, startLine: number, startCol: number } | null }} token */
  const tag = (token) => ({ name: String(token.tagName ?? '').toLowerCase(), offset: token.location?.startOffset ?? -1, line: token.location?.startLine ?? 1, column: token.location?.startCol ?? 1 });
  const ignore = () => {};
  /** @type {import('parse5').TokenHandler} */
  const handler = {
    onStartTag: (token) => void out.starts.push(tag(token)),
    onEndTag: (token) => void out.ends.push(tag(token)),
    onDoctype: (token) => void out.doctypes.push({ line: token.location?.startLine ?? 1, column: token.location?.startCol ?? 1 }),
    onComment: ignore,
    onCharacter: ignore,
    onNullCharacter: ignore,
    onWhitespaceCharacter: ignore,
    onEof: ignore,
    onParseError: ignore,
  };
  new Tokenizer({ sourceCodeLocationInfo: true }, handler).write(input, true);
  return out;
}

/** 1-based line/column of a string offset. @param {string} input @param {number} offset @returns {Position} */
function positionOf(input, offset) {
  const before = input.slice(0, offset);
  const line = before.split('\n').length;
  return { line, column: offset - before.lastIndexOf('\n') };
}

/**
 * The value of attribute `name`, or null.
 * @param {ElementNode} element
 * @param {string} name
 */
export function attr(element, name) {
  const found = element.attrs.find(([n]) => n === name);
  return found ? found[1] : null;
}
