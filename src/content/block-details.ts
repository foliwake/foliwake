// The `details` key of a block definition: the block is a native <details>, closed until the reader opens it, and its
// first field is the <summary>. It needs no JavaScript. The key enters the definition's signature only when it is set,
// so the signatures of every other block stay as they were.
//
//   "details": "title"
import type { Element, ElementContent } from 'hast';
import { elementOf, onLines } from './block-html.js';
import type { PackField } from './pack.js';

type Fail = (pointer: string, message: string, fix?: string | null) => void;

/** The `details` of a definition, in its signature too; nothing without the key, or with a wrong one (reported). */
export function detailsOf(raw: unknown, fields: readonly PackField[], at: string, fail: Fail): { details?: string } {
  if (raw === undefined) return {};
  const [first] = fields;
  const isSummary = first?.type === 'heading' && first.min === 1 && first.max === 1;
  if (isSummary && raw === first.name) return { details: raw as string };
  const message = '"details" must be the name of the first field, and that field a heading that occurs exactly once.';
  fail(at, message, 'Put the heading first, without "min" and "max", and name it in "details".');
  return {};
}

/** The rendered fields of a block inside its <details>: the first one is what the reader opens. */
export function inDetails([summary, ...rest]: readonly Element[]): ElementContent[] {
  return [elementOf('details', {}, onLines([elementOf('summary', {}, [summary]), ...rest]))];
}
