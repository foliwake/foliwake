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

// Never put an address, a search string or a source value in a cursor.
export function windowOf<T>(rows: T[], input: Paging, identity: unknown) {
  const pin = fingerprint(identity);
  let start = 0;
  if (input.cursor !== undefined) {
    const match = /^([a-f0-9]{64})_([1-9][0-9]{0,5})$/.exec(input.cursor);
    if (!match) throw refusal('CURSOR_INVALID', 'invalid', 'This cursor is invalid.');
    if (match[1] !== pin) throw refusal('CURSOR_STALE', 'conflict', 'The list changed. Start again at the first page.');
    start = Number(match[2]);
    if (start >= rows.length) throw refusal('CURSOR_INVALID', 'invalid', 'The position is outside this list.');
  }
  const end = start + (input.limit ?? 100);
  return { page: rows.slice(start, end), total: rows.length, cursor: end < rows.length ? pin + '_' + end : null };
}
