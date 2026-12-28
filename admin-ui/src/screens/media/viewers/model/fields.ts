// Reads the description of a model, which anybody may have written: a field is what it should be, or the file is
// damaged.
import { damaged } from './problem';

export type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function fieldsOf(value: unknown): Fields {
  if (!isFields(value)) throw damaged();
  return value;
}

/** A list of objects; none when the field is missing. */
export function rowsOf(value: unknown): Fields[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw damaged();
  return value.map(fieldsOf);
}

/** A list of texts; none when the field is missing. */
export function textsOf(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((each) => typeof each !== 'string')) throw damaged();
  return value;
}

/** A count, a size or a place: a whole number from 0. */
export function wholeOf(value: unknown, missing?: number): number {
  const number = value ?? missing;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0) throw damaged();
  return number;
}

/** Places in another list; none when the field is missing. */
export function placesOf(value: unknown): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw damaged();
  return value.map((each) => wholeOf(each));
}

/** The row at a place that another part of the file names. */
export function rowAt<T>(rows: readonly T[], place: unknown): T {
  const row = rows[wholeOf(place)];
  if (row === undefined) throw damaged();
  return row;
}

/** One extension of a part of the file; null when it has none of that name. */
export function extensionOf(row: Fields, name: string): Fields | null {
  if (row.extensions === undefined) return null;
  const extension = fieldsOf(row.extensions)[name];
  return extension === undefined ? null : fieldsOf(extension);
}

/** The fields of these names, as they are; nothing else of the row goes on. */
export function only(row: Fields, names: readonly string[]): Fields {
  return Object.fromEntries(names.filter((name) => row[name] !== undefined).map((name) => [name, row[name]]));
}
