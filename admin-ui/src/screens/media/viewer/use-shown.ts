// Which picture the viewer shows and which versions of it, one or two. It begins with the picture of the details and
// walks through the list they were opened from.
import { useEffect, useReducer, useRef } from 'react';

import type { CoreClient } from '../../../api/core';
import type { MediaItem, MediaList, MediaRow } from '../../../api/media-types';
import { isPicture } from '../file-kind';
import { failureOf } from '../use-answer';
import { type Shown, next } from './shown-model';

/** What the viewer needs of a picture in a list. */
export interface ListedPicture {
  id: string;
  title: string | null;
  current: Pick<MediaRow['current'], 'n'>;
}

/** The list a picture was opened from, as far as it is read. */
export interface Listing {
  items: readonly ListedPicture[];
  total: number;
  /** Reads the next page of it; null when all is there. */
  more: (() => void) | null;
  /** Where the next page begins: another one after each page, also after one that brought no picture. */
  cursor: string | null;
}

/** The pictures of a list, for the viewer to walk through; what is known to be another file is not counted. */
export function listingOf(list: MediaList | null, more: () => void): Listing {
  if (list === null) return { items: [], total: 0, more: null, cursor: null };
  const items = list.items.filter(isPicture);
  const total = list.total - (list.items.length - items.length);
  return { items, total, more: list.cursor ? more : null, cursor: list.cursor };
}

/** So many pictures before the end of what was read, the next ones are asked for. */
const AHEAD = 2;

export function useShown(core: CoreClient, site: string, start: { item: MediaItem; n: number }, listing: Listing) {
  const [shown, take] = useReducer(next, start, ({ item, n }): Shown => {
    return { asked: 0, id: item.id, item, failure: null, n, pair: null };
  });
  const asked = useRef(0);
  const reading = useRef<AbortController | null>(null);
  const { items, more, cursor } = listing;
  const at = items.findIndex(({ id }) => id === shown.id);

  useEffect(() => {
    if (at >= 0 && at >= items.length - AHEAD) more?.();
    // Once for each step and each page: a list that cannot be read is not asked for in a loop.
  }, [at, items.length, cursor]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => reading.current?.abort(), []);

  function open({ id, current }: ListedPicture) {
    asked.current += 1;
    const mine = asked.current;
    reading.current?.abort();
    reading.current = new AbortController();
    take({ kind: 'open', asked: mine, id, n: current.n });
    core.mediaItem(site, `~${id}`, reading.current.signal).then(
      (item) => take({ kind: 'read', asked: mine, item }),
      (error: unknown) => take({ kind: 'failed', asked: mine, failure: failureOf(error) }),
    );
  }
  const step = (by: number) => {
    const row = at < 0 ? undefined : items[at + by];
    return row === undefined ? null : () => open(row);
  };
  return {
    ...shown,
    take,
    row: at < 0 ? null : items[at]!,
    /** Its place in the list, from 1; null when the list does not have it. */
    place: at < 0 ? null : at + 1,
    previous: step(-1),
    next: step(1),
  };
}
