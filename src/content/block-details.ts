// The `details` key of a block definition: the root element of the block is a native <details>, closed until the reader
// opens it, and its first field is the <summary>. It needs no JavaScript. The fields stay the direct children of the
// root, as in every block. The key enters the definition's signature only when it is set, so the signatures of every
// other block stay as they were.
//
//   "details": "title"
import type { Element } from 'hast';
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

/**
 * The root element of such a block: its first field is the <summary>, which carries the field's name, with the heading
 * inside. The kit reads a field as its text, so the value is the one a heading field has in any other block.
 */
export function disclosure(properties: Element['properties'], [heading, ...rest]: readonly Element[]): Element {
  const { dataField, ...own } = heading.properties;
  const summary = elementOf('summary', { dataField }, [elementOf(heading.tagName, own, heading.children)]);
  return elementOf('details', properties, onLines([summary, ...rest]));
}
