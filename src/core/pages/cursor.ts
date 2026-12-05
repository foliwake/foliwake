// The cursor of a paged answer: the releases it was read from, what it lists, and the last page given
// (by path and ID, so a list continues where it stopped). A cursor of other releases is refused: the
// pages may have moved, so the client starts again from the first page.
import { refusal } from '../errors.js';
import type { PageRow } from './page-rows.js';
import type { PagesView } from './view.js';

interface Position {
  preview: string | null;
  live: string | null;
  /** What is listed: the folder, or the filter and source. */
  scope: string;
  /** The key of the last page given. */
  after: string;
}

const STALE = 'The pages changed since this cursor was given; start again from the first page.';
const INVALID = 'This cursor is not one this list gave.';

export function encodeCursor(view: PagesView, scope: string, last: PageRow): string {
  const position: Position = { preview: view.preview, live: view.live, scope, after: last.key };
  return Buffer.from(JSON.stringify(position)).toString('base64url');
}

function parsed(cursor: string): Position {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const position = value as Position;
    if (typeof position.scope === 'string' && typeof position.after === 'string') return position;
  } catch {
    // Not one of ours: refused below.
  }
  throw refusal('CURSOR_INVALID', 'invalid', INVALID);
}

/** The key after which the answer goes on; null without a cursor. */
export function decodeCursor(cursor: string | undefined, view: PagesView, scope: string): string | null {
  if (cursor === undefined) return null;
  const position = parsed(cursor);
  if (position.scope !== scope) throw refusal('CURSOR_INVALID', 'invalid', INVALID);
  if (position.preview !== view.preview || position.live !== view.live) {
    throw refusal('CURSOR_STALE', 'conflict', STALE);
  }
  return position.after;
}

/** The first index of `rows` (sorted by key) after `after`. */
function firstAfter(rows: readonly PageRow[], after: string): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (rows[middle].key <= after) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Up to `limit` rows after the cursor's key, and the cursor of the rest (null: none left). */
export function pageOf(rows: readonly PageRow[], after: string | null, limit: number) {
  const start = after === null ? 0 : firstAfter(rows, after);
  const page = rows.slice(start, start + limit);
  const more = start + limit < rows.length;
  return { page, more };
}
