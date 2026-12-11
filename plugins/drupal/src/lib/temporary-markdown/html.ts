// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// Reads one Drupal `basic_html` field value (the stored CKEditor 5 output, not the rendered `processed`
// value) with parse5 7.3.0 — the WHATWG HTML parser — and returns a small positioned tree for the
// converter. Every repair the parser would make silently is refused (see parseFragment).
import { parseFragment as parse5Fragment } from 'parse5';

import { convertNodes, newTreeWalk, type TreeWalk } from './html-tree.js';
import { PARSE_ERRORS, tokensOf, type SourceTokens } from './html-tokens.js';
import type { ElementNode, HtmlParse, P5Node, Position } from './html-types.js';

export type { ElementNode, HtmlNode, HtmlParse, HtmlProblem, Loc, P5Node, Position, TextNode } from './html-types.js';

type ParseError = { code: string; line: number; column: number };

const fail = (message: string, at: Position): HtmlParse => ({
  ok: false,
  problem: { code: 'DRUPAL_HTML_MALFORMED', message, line: at.line, column: at.column },
});

/** The parse5 fragment of `input`, with the parse errors it reported appended to `errors`. */
function parse5Tree(input: string, errors: ParseError[]): P5Node {
  const fragment = parse5Fragment(input, {
    sourceCodeLocationInfo: true,
    onParseError: (e) => void errors.push({ code: e.code, line: e.startLine, column: e.startCol }),
  });
  return fragment as unknown as P5Node;
}

/** The message of the first parse error. */
const parseErrorMessage = (first: ParseError): string =>
  `the HTML parser reports ${PARSE_ERRORS[first.code] ?? `a parse error (${first.code})`} ` +
  `at line ${first.line}, column ${first.column}`;

/**
 * Every tag the author wrote must be in the tree: start tags the parser discards (a <tr> outside a
 * table, <body>/<html> wrappers, a nested <form>, …) and end tags that close nothing are errors.
 */
function discardedTag(source: SourceTokens, walk: TreeWalk): HtmlParse | null {
  for (const tag of source.starts) {
    if (walk.startTags.get(tag.offset) === tag.name) continue;
    const message =
      `the start tag <${tag.name}> at line ${tag.line}, column ${tag.column} was discarded by the HTML parser ` +
      '(for example a table part outside a table, or a <body>/<html> wrapper); it is not allowed here';
    return fail(message, tag);
  }
  for (const tag of source.ends) {
    if (walk.endTags.has(tag.offset)) continue;
    const message =
      `the end tag </${tag.name}> at line ${tag.line}, column ${tag.column} closes no open element ` +
      '(stray or misnested end tag)';
    return fail(message, tag);
  }
  return null;
}

/**
 * Parses one field value.
 *
 * parse5 always produces a tree: it silently repairs markup (implied end
 * tags, misnested formatting reopened by the adoption agency, stray end tags
 * and DOCTYPEs dropped, duplicate attributes dropped). A repair can change
 * what the author wrote, so every repair is refused here (DR-9: no silent
 * loss, the page becomes an error with a position):
 * 1. every parse error parse5 reports (tokenizer level: entities, attribute
 *    quoting, NUL, CDATA, unterminated comments/tags, …);
 * 2. a DOCTYPE token in the value (found by the tokenizer, so "<!DOCTYPE" inside a
 *    comment or an attribute value is not one);
 * 3. an element the parser created without a start tag in the source
 *    (implied <tbody>, a formatting element reopened after misnesting);
 * 4. a non-void element without its own end tag (`<p>a<p>b`, `<li>`
 *    without `</li>`, an element left open by misnesting);
 * 5. a start or end tag the author wrote that is not in the tree (a <tr>
 *    outside a table, <body>/<html> wrappers, stray `</em>`), found by
 *    comparing the tokenizer's own tags with the tree's source locations;
 * 5b. content the parser moved (foster parenting, adoption agency): every
 *    node must follow the previous one and lie inside its parent's range;
 * 6. raw-text and foreign elements (script, style, iframe, svg, …);
 * 7. elements nested deeper than MAX_NESTING_DEPTH: the readers walk the tree
 *    recursively, and a body of thousands of nested tags would overflow the stack.
 * HTML comments are skipped and counted (not visible content).
 * Rules 1, 2 and 5 are checked here, 3, 4, 5b, 6 and 7 by the tree walk (html-tree.ts).
 */
export function parseFragment(input: string): HtmlParse {
  const errors: ParseError[] = [];
  const fragment = parse5Tree(input, errors);
  const first = errors[0];
  if (first) return fail(parseErrorMessage(first), first);

  // The source's own tokens (the tokenizer alone, without tree construction): what the author wrote.
  const source = tokensOf(input);
  const doctype = source.doctypes[0];
  if (doctype) return fail('a DOCTYPE declaration is not allowed in a field value', doctype);

  // The tree: which source start and end tags it accounts for, in which order and nesting.
  const walk = newTreeWalk();
  const children = convertNodes(walk, fragment.childNodes ?? [], { line: 1, column: 1 }, null, 1);
  if (walk.problem) return { ok: false, problem: walk.problem };
  return discardedTag(source, walk) ?? { ok: true, children, comments: walk.comments };
}

/** The value of attribute `name`, or null. */
export function attr(element: ElementNode, name: string): string | null {
  const found = element.attrs.find(([n]) => n === name);
  return found ? found[1] : null;
}
