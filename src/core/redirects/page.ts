import { createHash } from 'node:crypto';
import { z } from 'zod';
import { refusal } from '../errors.js';
import { cursorSchema } from '../pages/schemas.js';

export const paging = {
  limit: z.number().int().min(1).max(100).optional(),
  cursor: cursorSchema.optional(),
};

export type Paging = z.output<z.ZodObject<typeof paging>>;

export const totals = { total: z.number(), cursor: z.string().nullable() };

export function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Where a request starts in its list. A malformed cursor is refused before anything is computed. */
export function positionOf({ cursor }: Paging) {
  if (cursor === undefined) return 0;
  const match = /^[a-f0-9]{64}_([1-9][0-9]{0,5})$/.exec(cursor);
  if (!match) throw refusal('CURSOR_INVALID', 'invalid', 'This cursor is invalid.');
  return Number(match[1]);
}

/** A list by its length and a reader of positions, so a holder need not have every row at hand. */
export interface Listed<T> {
  total: number;
  read(start: number, end: number): T[];
}

// Never put an address, a search string or a source value in a cursor.
export function windowOf<T>(rows: Listed<T>, input: Paging, identity: unknown) {
  const pin = fingerprint(identity);
  const start = positionOf(input);
  if (input.cursor !== undefined) {
    const stale = !input.cursor.startsWith(pin + '_');
    if (stale) throw refusal('CURSOR_STALE', 'conflict', 'The list changed. Start again at the first page.');
    if (start >= rows.total) throw refusal('CURSOR_INVALID', 'invalid', 'The position is outside this list.');
  }
  const end = start + (input.limit ?? 100);
  return { page: rows.read(start, end), total: rows.total, cursor: end < rows.total ? pin + '_' + end : null };
}
