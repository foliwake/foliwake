// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// One conversion's state shared by its readers: the caller's context (embeds, links) and the problems
// (the page is refused) and warnings (something was not published) found so far.
import type { ConvertContext, Problem } from './convert-types.js';
import type { ElementNode, Position } from './html.js';

export const UNSUPPORTED = 'DRUPAL_HTML_UNSUPPORTED';

export type Conversion = { context: ConvertContext; problems: Problem[]; warnings: Problem[] };

/** Records a problem at `at` (the page is not accepted). */
export function problem(c: Conversion, at: Position, element: string, message: string, code = UNSUPPORTED): void {
  c.problems.push({ code, message, line: at.line, column: at.column, element });
}

/** Records a warning at `at` (something was not published). */
export function warn(
  c: Conversion,
  at: Position,
  element: string,
  message: string,
  code = 'DRUPAL_HTML_DROPPED',
): void {
  c.warnings.push({ code, message, line: at.line, column: at.column, element });
}

/** The element as it is named in messages: `<name>`. */
export const describe = (el: ElementNode): string => `<${el.name}>`;
