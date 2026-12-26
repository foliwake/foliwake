// Which picture the viewer shows and which versions of it, one or two. It begins with the picture of the details and
// walks through the list they were opened from.
import { useEffect, useRef, useState } from 'react';

import type { CoreClient } from '../../../api/core';
import type { MediaItem, MediaRow } from '../../../api/media-types';
import { type Failure, failureOf } from '../use-media';
import type { Pair } from './version-pair';

/** The list a picture was opened from, as far as it is read. */
export interface Listing {
  items: readonly MediaRow[];
  total: number;
  /** Reads the next pictures of it; null when all are there. */
  more: (() => void) | null;
}

interface Shown {
  id: string;
  /** Null while it is read. */
  item: MediaItem | null;
  failure: Failure | null;
  n: number;
}

/** So many pictures before the end of what was read, the next ones are asked for. */
const AHEAD = 2;

export function useShown(core: CoreClient, site: string, start: { item: MediaItem; n: number }, listing: Listing) {
  const [shown, setShown] = useState<Shown>({ id: start.item.id, item: start.item, failure: null, n: start.n });
  const [pair, setPair] = useState<Pair | null>(null);
  const asked = useRef(shown.id);
  const { items, more } = listing;
  const at = items.findIndex(({ id }) => id === shown.id);

  useEffect(() => {
    if (at >= 0 && at >= items.length - AHEAD) more?.();
    // Once for each step and each answer: a list that cannot be read is not asked for in a loop.
  }, [at, items.length]); // eslint-disable-line react-hooks/exhaustive-deps

  function open({ id, current }: MediaRow) {
    asked.current = id;
    setPair(null);
    setShown({ id, item: null, failure: null, n: current.n });
    core.mediaItem(site, `~${id}`).then(
      (item) => asked.current === id && setShown({ id, item, failure: null, n: item.current }),
      (error: unknown) => asked.current === id && setShown((now) => ({ ...now, failure: failureOf(error) })),
    );
  }
  const step = (by: number) => {
    const next = at < 0 ? undefined : items[at + by];
    return next === undefined ? null : () => open(next);
  };
  return {
    ...shown,
    row: at < 0 ? null : items[at]!,
    /** Its place in the list, from 1; null when the list does not have it. */
    place: at < 0 ? null : at + 1,
    previous: step(-1),
    next: step(1),
    pair,
    setPair,
    setVersion: (n: number) => setShown((now) => ({ ...now, n })),
  };
}
