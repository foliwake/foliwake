// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// The positioned tree the HTML reader returns to the converter, and the shape of the parse5 nodes it
// reads (only the fields used, as parse5 7.3.0 produces them with source locations).

export type Position = { line: number; column: number };
export type TextNode = { type: 'text'; value: string } & Position;
export type ElementNode = {
  type: 'element';
  name: string;
  attrs: Array<[string, string]>;
  children: HtmlNode[];
} & Position;
export type HtmlNode = TextNode | ElementNode;
export type HtmlProblem = { code: 'DRUPAL_HTML_MALFORMED'; message: string } & Position;
export type HtmlParse = { ok: true; children: HtmlNode[]; comments: number } | { ok: false; problem: HtmlProblem };

/** A source location of parse5 (sourceCodeLocationInfo). */
export type Loc = { startLine: number; startCol: number; startOffset: number; endOffset: number };

/** A parse5 tree node. */
export type P5Node = {
  nodeName: string;
  tagName?: string;
  value?: string;
  data?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: P5Node[];
  namespaceURI?: string;
  sourceCodeLocation?: (Loc & { startTag?: Loc; endTag?: Loc; attrs?: Record<string, Loc> }) | null;
};
