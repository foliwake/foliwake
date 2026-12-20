// One CellData as a typed cell of `sheet-table/1` (sheets-read.ts). A cell is its effective value (a formula's
// calculated value); a number keeps its displayed text exactly as shown (also an empty one: the engine refuses a
// number shown as other text where text is read), and a number with a date or date-time format is that kind's serial
// number. An absent or empty effective value is an empty cell; any other shape, or two kinds of value at once, is
// refused as a retryable failure, never read as empty.
import type { SheetCell } from 'foliwake/plugin-api';

import { isRecord } from './json.js';
import { unexpected } from './sheets-answer.js';

const KINDS = ['stringValue', 'numberValue', 'boolValue', 'errorValue', 'formulaValue'] as const;

/** A displayed text of a cell: "" when it has none; a present one that is no text is refused. */
export function shownText(cell: Record<string, unknown> | undefined, what: string): string {
  const shown = cell?.formattedValue;
  if (shown === undefined) return '';
  if (typeof shown !== 'string') throw unexpected(what);
  return shown;
}

/** The number format type of a cell, or null; a present format of another shape is refused. */
function formatType(cell: Record<string, unknown>, what: string): string | null {
  const format = cell.effectiveFormat;
  if (format === undefined) return null;
  if (!isRecord(format)) throw unexpected(what);
  const number = format.numberFormat;
  if (number === undefined) return null;
  if (!isRecord(number) || (number.type !== undefined && typeof number.type !== 'string')) throw unexpected(what);
  return typeof number.type === 'string' ? number.type : null;
}

function numberCell(cell: Record<string, unknown>, value: number, what: string): SheetCell {
  const type = formatType(cell, what);
  if (type === 'DATE') return { kind: 'date', value };
  if (type === 'DATE_TIME') return { kind: 'datetime', value };
  return { kind: 'number', value, text: shownText(cell, what) };
}

/** The one kind of value an effective value holds (none: an empty cell); two kinds contradict each other. */
function kindOf(value: Record<string, unknown>, what: string): (typeof KINDS)[number] | null {
  const present = KINDS.filter((kind) => value[kind] !== undefined);
  const unknown = Object.keys(value).some((key) => !(KINDS as readonly string[]).includes(key));
  if (present.length > 1 || unknown || present[0] === 'formulaValue') throw unexpected(what);
  return present[0] ?? null;
}

/** A CellData as a typed cell; an empty cell (no effective value, or an empty one) is null. */
export function typedCell(cell: Record<string, unknown> | undefined, what: string): SheetCell | null {
  const shown = shownText(cell, what); // a present displayed text of another shape is refused, whatever the value
  const value = cell?.effectiveValue === undefined ? {} : cell.effectiveValue;
  if (!isRecord(value)) throw unexpected(what);
  const kind = kindOf(value, what);
  // A cell that shows text has a value: an absent or empty one contradicts it, and is never read as a blank.
  if (kind === null && shown !== '') throw unexpected(what);
  if (kind === null) return null;
  const v = value[kind];
  if (kind === 'errorValue' && isRecord(v)) return { kind: 'error' };
  if (kind === 'stringValue' && typeof v === 'string') return { kind: 'string', value: v };
  if (kind === 'boolValue' && typeof v === 'boolean') return { kind: 'bool', value: v };
  if (kind === 'numberValue' && typeof v === 'number' && Number.isFinite(v)) return numberCell(cell ?? {}, v, what);
  throw unexpected(what);
}
