// The cursor of a list: the path the next page goes on after, bound to the site and the filters of its list by their
// digest, so that its size does not grow with them. One given for another site or other filters is refused.
import { createHash } from 'node:crypto';

import type { z } from 'zod';

import { isPath } from '../../catalog/index.js';
import { refusal } from '../errors.js';
import type { listInput } from './schemas.js';

type ListInput = z.output<typeof listInput>;

/** Raised when the fields of a cursor change their meaning. */
const VERSION = 1;

/** The list a cursor belongs to; the order of the tags and a repeated one make no other list. */
function listDigest({ site, folder, kind, tags, query }: ListInput): string {
  const filters = [site, folder ?? null, kind ?? null, tags ? [...new Set(tags)].sort() : null, query ?? null];
  return createHash('sha256').update(JSON.stringify(filters)).digest('base64url');
}

export const encodeCursor = (input: ListInput, after: string): string =>
  Buffer.from(JSON.stringify([VERSION, listDigest(input), after])).toString('base64url');

function parsed(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** The path after which the list goes on; null for the first page. */
export function decodeCursor(input: ListInput): string | null {
  if (input.cursor === undefined) return null;
  const position = parsed(input.cursor);
  if (Array.isArray(position) && position.length === 3) {
    const [version, list, after] = position as unknown[];
    if (version === VERSION && list === listDigest(input) && isPath(after)) return after as string;
  }
  throw refusal('CURSOR_INVALID', 'invalid', 'This cursor is not one this list gave.');
}
