// The cursor of a list: the place of the last item of a page, after which the next page goes on, bound to the site, the
// filters and the order of its list by their digest, so that its size does not grow with them. One given for another
// site, other filters or another order is refused.
import { createHash } from 'node:crypto';

import type { z } from 'zod';

import { isPath } from '../../catalog/index.js';
import { refusal } from '../errors.js';
import type { listInput } from './schemas.js';

type ListInput = z.output<typeof listInput>;

/** Raised when the fields of a cursor change their meaning. */
const VERSION = 2;

/** Where an item is in a list: by its path, or by a time (read.ts) and then its path. */
export interface Place {
  /** Null in path order. */
  at: string | null;
  path: string;
}

/** The list a cursor belongs to; the order of the tags and a repeated one make no other list. */
function listDigest({ site, folder, kind, tags, query, withoutAlt, trashed, order }: ListInput): string {
  const wanted = tags ? [...new Set(tags)].sort() : null;
  const texts = [site, folder ?? null, kind ?? null, wanted, query ?? null];
  const filters = [...texts, withoutAlt ?? false, trashed ?? false, order ?? 'path'];
  return createHash('sha256').update(JSON.stringify(filters)).digest('base64url');
}

export const encodeCursor = (input: ListInput, { at, path }: Place): string =>
  Buffer.from(JSON.stringify([VERSION, listDigest(input), at, path])).toString('base64url');

function parsed(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** The place after which the list goes on; null for the first page. */
export function decodeCursor(input: ListInput): Place | null {
  if (input.cursor === undefined) return null;
  const position = parsed(input.cursor);
  if (Array.isArray(position) && position.length === 4) {
    const [version, list, at, path] = position as unknown[];
    const isTime = input.order === 'newest' ? typeof at === 'string' : at === null;
    if (version === VERSION && list === listDigest(input) && isTime && isPath(path)) return { at, path } as Place;
  }
  throw refusal('CURSOR_INVALID', 'invalid', 'This cursor is not one this list gave.');
}
