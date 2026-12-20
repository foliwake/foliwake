// A typed Sheet cell as a source value of its field's type (docs/contracts/structured-content.md §5.6). The model
// decides the type, never the Sheet: a cell is turned into the value a JSON file would hold for that type, and
// `normalizeValue` then applies the same rules to both, so equal rows give one version from a Sheet and from JSON.
// The effective value is read (a formula's result), never the locale's text, except where a rule says so.
import { JsonNumber } from '../json-text.js';
import type { SourceValue } from '../normalize.js';
import type { ModelField } from './model-field.js';
import { serialDate, serialDatetime } from './sheet-dates.js';

/** A broken cell rule, without the column: the caller adds it. */
export class CellRule extends Error {}

/** A stored cell: `["s", text]`, `["n", value, shown]`, `["b", bool]`, `["d", serial]`, `["t", serial]`, `["e"]`. */
type Stored = ['s', string] | ['n', number, string] | ['b', boolean] | ['d', number] | ['t', number] | ['e'];

const json = (value: unknown): SourceValue => ({ kind: 'json', value });
const csv = (text: string): SourceValue => ({ kind: 'csv', text });

const TEXT_FIELD = ['string', 'markdown', 'ref', 'file', 'url'];
const AS_TEXT = 'format the column as plain text';

/** A number as the shortest decimal text that gives it back, without an exponent. */
export function plainDecimal(value: number): string {
  const text = String(value);
  const match = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (match === null) return text;
  const [, sign, first, rest = '', exponent] = match;
  const digits = `${first}${rest}`;
  const point = 1 + Number(exponent);
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** A text field: a text cell as it is; a number only when it is shown as its own plain digits (`007` is not). */
function textSource(cell: Stored): SourceValue {
  if (cell[0] === 's') return json(cell[1]);
  if (cell[0] === 'n') {
    if (Number.isSafeInteger(cell[1]) && cell[2] === String(cell[1])) return json(cell[2]);
    throw new CellRule(`a number shown as other text than its digits; ${AS_TEXT}`);
  }
  if (cell[0] === 'b') throw new CellRule('a checkbox or a boolean, not text');
  throw new CellRule(`a date, not text; ${AS_TEXT}`);
}

function intSource(cell: Stored): SourceValue {
  if (cell[0] === 's') return csv(cell[1]);
  if (cell[0] === 'n') {
    if (!Number.isSafeInteger(cell[1])) throw new CellRule('not a whole number in the safe range');
    return json(new JsonNumber(String(cell[1] === 0 ? 0 : cell[1])));
  }
  throw new CellRule('not a number');
}

function decimalSource(cell: Stored): SourceValue {
  if (cell[0] === 's') return json(cell[1]);
  if (cell[0] === 'n') return json(plainDecimal(cell[1]));
  throw new CellRule('not a number');
}

function boolSource(cell: Stored): SourceValue {
  if (cell[0] === 'b') return json(cell[1]);
  if (cell[0] === 's' && (cell[1] === 'true' || cell[1] === 'false')) return json(cell[1] === 'true');
  throw new CellRule('not a checkbox, a boolean, or the text true or false');
}

function dateSource(cell: Stored, zone: string, type: 'date' | 'datetime'): SourceValue {
  if (cell[0] === 's') return json(cell[1]);
  if (cell[0] !== 'd' && cell[0] !== 't') {
    throw new CellRule(`not a ${type === 'date' ? 'date' : 'date-time'}; format the column as a date or type ISO 8601`);
  }
  const converted = type === 'date' ? serialDate(cell[1]) : serialDatetime(cell[1], zone);
  if (!converted.ok) throw new CellRule(converted.problem);
  return json(converted.text);
}

function jsonSource(cell: Stored): SourceValue {
  if (cell[0] === 's') return csv(cell[1]);
  if (cell[0] === 'n') return json(new JsonNumber(String(cell[1])));
  if (cell[0] === 'b') return json(cell[1]);
  throw new CellRule('a date, not JSON');
}

function typedSource(cell: Stored, field: ModelField, zone: string): SourceValue {
  if (TEXT_FIELD.includes(field.type)) return textSource(cell);
  switch (field.type) {
    case 'int':
      return intSource(cell);
    case 'decimal':
      return decimalSource(cell);
    case 'bool':
      return boolSource(cell);
    case 'date':
    case 'datetime':
      return dateSource(cell, zone, field.type);
    default:
      return jsonSource(cell);
  }
}

/** The stored cell of a raw table of format `sheet`, NFC text inside. */
function storedOf(text: string): Stored {
  const cell = JSON.parse(text) as Stored;
  if (cell[0] === 's') return ['s', cell[1].normalize('NFC')];
  if (cell[0] === 'n') return ['n', cell[1], cell[2].normalize('NFC')];
  return cell;
}

/**
 * A Sheet cell (its stored text, or null for an empty cell) as the source value of `field`: what a JSON cell of that
 * type would be. A formula error, or a cell that does not fit the type, is a CellRule (a row error).
 */
export function sheetSource(text: string | null, field: ModelField, zone: string): SourceValue {
  if (text === null) return json(undefined);
  const cell = storedOf(text);
  if (cell[0] === 'e') throw new CellRule('a formula error (such as #REF!)');
  return typedSource(cell, field, zone);
}
