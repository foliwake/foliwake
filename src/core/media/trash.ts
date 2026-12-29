// The trash of the catalog (docs/contracts/media-catalog.md §11): an item leaves the lists and keeps its names, its
// versions and their bytes, until it is restored. It is refused while a page of the live site or of the preview shows
// the item. That is asked once, under the site's lease, in which previews and publications run too: a request that
// passed may still end after a later publication, when a server stopped between its entry and the root. Such a page
// goes on, for nothing it needs is gone.
import type { z } from 'zod';

import type { CatalogState } from '../../catalog/index.js';
import { refusal } from '../errors.js';
import type { CoreContext } from '../trpc.js';
import type { Media } from './access.js';
import { requireItem } from './lookup.js';
import type { Change, restoreInput, trashInput } from './schemas.js';
import type { ItemUses, UsedOnPage, UsingPage } from './uses-schemas.js';
import { usesFor } from './uses.js';
import { Unchanged, type Work, run } from './write.js';

/** How many pages a refusal names; `media.uses` has the others. */
const PAGES_NAMED = 5;

/** The page as each channel that shows the item has it: a page may have another path in the preview. */
function whereOf({ live, preview }: UsingPage): string {
  const nameOf = ({ path, shared }: UsedOnPage) => (shared === null ? path : `the ${shared} of the site`);
  if (live && preview && nameOf(live) === nameOf(preview)) return `${nameOf(live)} (live and preview)`;
  const places = [...(live ? [`${nameOf(live)} (live)`] : []), ...(preview ? [`${nameOf(preview)} (preview)`] : [])];
  return places.join(', ');
}

export function inUse({ pages, total }: ItemUses) {
  const named = pages.slice(0, PAGES_NAMED);
  const more = total > named.length ? ` and ${total - named.length} more` : '';
  const where = `${total === 1 ? 'A page shows' : `${total} pages show`} it: ${named.map(whereOf).join(', ')}${more}.`;
  const [these, them] = total === 1 ? ['that page', 'it'] : ['these pages', 'them'];
  const how = `Take it off ${these}, preview and publish ${them}, then try again.`;
  // Nothing is said of an earlier try of the request, which may still be on its way.
  return refusal('MEDIA_ITEM_IN_USE', 'conflict', `It cannot go to the trash now. ${where} ${how}`);
}

type StateChange = Pick<z.output<typeof trashInput>, 'request' | 'item' | 'rev'>;

/** The work both ways: an item that is as asked already is left alone, whatever revision its client saw. */
function workOf(media: Media, op: 'item.trash' | 'item.restore', { request, item: name, rev }: StateChange): Work {
  const target = (state: CatalogState) => requireItem(media, state, name, 'write');
  const wanted = op === 'item.trash' ? 'trashed' : 'active';
  return {
    request,
    outcome: 'changed',
    payload(state) {
      const { id } = target(state);
      return { item: id, changes: [{ op, item: id, expect: { rev } }] };
    },
    decide(state) {
      const item = target(state);
      if (item.state === wanted) throw new Unchanged(item);
    },
  };
}

export function trashItem(ctx: CoreContext, media: Media, input: z.output<typeof trashInput>): Promise<Change> {
  const admit = async (state: CatalogState) => {
    const { id, rev, state: now } = requireItem(media, state, input.item, 'write');
    // The journal refuses an earlier revision for good, which also settles an earlier try of the request. A later one
    // may still become the item's before the commit, as by a restore on its way, so its uses are looked at.
    const isSettled = now === 'trashed' ? input.rev <= rev : input.rev < rev;
    if (isSettled) return;
    const uses = await usesFor(ctx, media, `~${id}`);
    if (uses.total > 0) throw inUse(uses);
  };
  return run(media, { ...workOf(media, 'item.trash', input), admit });
}

/** Nothing can be in its way: its path and former paths were its own all the time. */
export const restoreItem = (media: Media, input: z.output<typeof restoreInput>): Promise<Change> =>
  run(media, workOf(media, 'item.restore', input));
