// Reading the catalog: a filtered page of items, one item with its versions, and what became of a request. A list is
// read from the whole state in memory; pages follow the path order, so an item renamed between two pages can be missed
// or seen twice.
import type { z } from 'zod';

import type { CatalogItem } from '../../catalog/index.js';
import { refusal } from '../errors.js';
import { type Media, mayUse } from './access.js';
import type { ItemList, ItemView, RequestView, listInput } from './schemas.js';
import { requireItem, rowOf, viewOf } from './view.js';

type ListInput = z.output<typeof listInput>;

const DEFAULT_LIMIT = 50;

/** Every text of an item a query looks in. */
function textsOf({ path, title, tags, fields }: CatalogItem): string[] {
  const { alt = '' } = fields;
  return [path, title, ...tags, ...(typeof alt === 'string' ? [alt] : Object.values(alt))];
}

function fits(item: CatalogItem, { folder, kind, tags, query }: ListInput): boolean {
  if (folder !== undefined && !item.path.startsWith(`${folder}/`)) return false;
  if (kind !== undefined && item.kind !== kind) return false;
  if (tags !== undefined && !tags.every((tag) => item.tags.includes(tag))) return false;
  if (query === undefined) return true;
  const wanted = query.toLowerCase();
  return textsOf(item).some((text) => text.toLowerCase().includes(wanted));
}

/** The filters a cursor belongs to: one given for other filters is refused. */
const scopeOf = ({ folder, kind, tags, query }: ListInput): string => JSON.stringify([folder, kind, tags, query]);

const encodeCursor = (input: ListInput, after: string): string =>
  Buffer.from(JSON.stringify({ scope: scopeOf(input), after })).toString('base64url');

/** The path after which the list goes on; null for the first page. */
function decodeCursor(input: ListInput): string | null {
  if (input.cursor === undefined) return null;
  try {
    const position = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (position.scope === scopeOf(input) && typeof position.after === 'string') return position.after;
  } catch {
    // Not one of ours: refused below.
  }
  throw refusal('CURSOR_INVALID', 'invalid', 'This cursor is not one this list gave.');
}

const byPath = (a: CatalogItem, b: CatalogItem): number => (a.path < b.path ? -1 : 1);

export async function listItems(media: Media, input: ListInput): Promise<ItemList> {
  const after = decodeCursor(input);
  const { state } = await media.catalog.read();
  const items = Object.values(state.items).filter((item) => mayUse(media, item, 'read') && fits(item, input));
  const rest = items.sort(byPath).filter((item) => after === null || item.path > after);
  const page = rest.slice(0, input.limit ?? DEFAULT_LIMIT);
  const cursor = page.length < rest.length ? encodeCursor(input, page.at(-1)!.path) : null;
  return { items: page.map(rowOf), total: items.length, cursor };
}

export async function getItem(media: Media, name: string): Promise<ItemView> {
  const { state } = await media.catalog.read();
  return viewOf(media.store, requireItem(media, state, name, 'read'));
}

/** What became of a request, by its id alone. */
export async function requestState(media: Media, request: string): Promise<RequestView> {
  const found = await media.catalog.status(request, null);
  if (found.status === 'void') return { request, state: 'void', reason: found.reason };
  const isKnown = found.status === 'applied' || found.status === 'pending';
  return { request, state: isKnown ? (found.status as 'applied' | 'pending') : 'unknown', reason: null };
}
