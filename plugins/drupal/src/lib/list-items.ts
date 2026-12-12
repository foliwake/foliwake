// listItems of a drupal scan: one JSON:API page of one language per batch (the cursor is the language
// index and the offset), each member recorded in the scan; after the last language, the generated list
// page of every language that has articles.
import type { ItemBatch, ItemDescriptor, OperationContext } from 'foliwake/plugin-api';

import { SourceFailure, isRecord } from './http.js';
import { nativeIdOf } from './identity.js';
import { listPage, listRevision } from './listing.js';
import type { Member } from './members.js';
import type { ScanState } from './scan-state.js';
import type { Site } from './site.js';

type Position = { l: number; o: number };

/** The position a cursor names (null: the start). */
function positionOf(cursor: string | null): Position {
  if (cursor === null) return { l: 0, o: 0 };
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    // reported below
  }
  if (!isRecord(parsed) || !Number.isSafeInteger(parsed.l) || !Number.isSafeInteger(parsed.o)) {
    throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'invalid cursor');
  }
  return { l: Number(parsed.l), o: Number(parsed.o) };
}

/** Records a page's members in the scan; an article seen twice means the listing moved under the scan. */
function remember(known: Member[], members: Member[], langcode: string): void {
  for (const m of members) {
    if (known.some((k) => k.uuid === m.uuid)) {
      const message = `the ${langcode} article list changed while it was read (an article appeared twice)`;
      throw new SourceFailure('SOURCE_CHANGED', message, { retryable: true });
    }
    known.push(m);
  }
}

/** The generated list pages (one per language with articles) the scope wants. */
function listItemsOf(site: Site, scan: ScanState, wanted: (id: string) => boolean): ItemDescriptor[] {
  const items: ItemDescriptor[] = [];
  for (const l of site.settings.languages) {
    const members = scan.members.get(l.langcode) ?? [];
    const id = `list:${l.langcode}`;
    if (members.length > 0 && wanted(id)) {
      items.push({ nativeId: id, revision: listRevision(site, l, members), title: l.listTitle });
    }
  }
  return items;
}

/** One batch of a scan. */
export async function listBatch(
  site: Site,
  scan: ScanState,
  cursor: string | null,
  op: OperationContext,
): Promise<ItemBatch> {
  const position = positionOf(cursor);
  const lang = site.settings.languages[position.l];
  if (!lang) throw new SourceFailure('SOURCE_INVALID_OUTPUT', 'invalid cursor');
  if (position.o === 0) scan.members.set(lang.langcode, []);
  const page = await listPage(site, op, lang, position.o);
  remember(scan.members.get(lang.langcode) as Member[], page.members, lang.langcode);
  const wanted = (id: string): boolean => scan.scope.kind === 'all' || scan.scope.nativeIds.includes(id);
  const items: ItemDescriptor[] = page.members
    .filter((m) => wanted(nativeIdOf(m)))
    .map((m) => ({ nativeId: nativeIdOf(m), revision: m.revision, title: m.title }));
  if (page.more) return { items, next: JSON.stringify({ l: position.l, o: position.o + page.count }), complete: false };
  if (position.l + 1 < site.settings.languages.length) {
    return { items, next: JSON.stringify({ l: position.l + 1, o: 0 }), complete: false };
  }
  // Every language listed: the generated list pages (one per language with articles).
  scan.complete = true;
  if (site.settings.list) items.push(...listItemsOf(site, scan, wanted));
  return { items, next: null, complete: true };
}
