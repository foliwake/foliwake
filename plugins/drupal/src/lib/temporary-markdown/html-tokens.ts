// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// What the author wrote, as the parse5 tokenizer alone sees it (no tree construction): start tags,
// end tags and DOCTYPEs with their source positions, and readable texts for the parse errors an
// editor value can plausibly contain.
import { Tokenizer, type TokenHandler } from 'parse5';

import type { Position } from './html-types.js';

export type SourceTag = { name: string; offset: number; line: number; column: number };
export type SourceTokens = { starts: SourceTag[]; ends: SourceTag[]; doctypes: Position[] };

type LocatedToken = {
  tagName?: string;
  location: { startOffset: number; startLine: number; startCol: number } | null;
};

/** Readable texts for the parse5 error codes an editor value can plausibly contain. */
export const PARSE_ERRORS: Record<string, string> = {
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
};

/** A tag token with its name in lower case and its position (offset -1, line 1, column 1 when unknown). */
const tag = (token: LocatedToken): SourceTag => ({
  name: String(token.tagName ?? '').toLowerCase(),
  offset: token.location?.startOffset ?? -1,
  line: token.location?.startLine ?? 1,
  column: token.location?.startCol ?? 1,
});

/**
 * The tags and declarations of a value as the tokenizer alone sees them (no tree construction):
 * start tags, end tags and DOCTYPEs with their source positions. Comments, attribute values and
 * character references are lexical context, so "<!DOCTYPE" inside them is no declaration.
 */
export function tokensOf(input: string): SourceTokens {
  const out: SourceTokens = { starts: [], ends: [], doctypes: [] };
  const ignore = (): void => {};
  const handler: TokenHandler = {
    onStartTag: (token) => void out.starts.push(tag(token)),
    onEndTag: (token) => void out.ends.push(tag(token)),
    onDoctype: (token) =>
      void out.doctypes.push({ line: token.location?.startLine ?? 1, column: token.location?.startCol ?? 1 }),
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
