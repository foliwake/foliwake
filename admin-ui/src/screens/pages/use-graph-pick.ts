// Choosing pages for the storage graph in the Pages list: a mode of the list, apart from choosing what to publish,
// so the two sets of ticks never mix. At most five pages; they stay chosen while the dashboard runs, so coming back
// from the graph finds them. Offered to those who may inspect the storage (admins).
import { useState } from 'react';

import { MAX_GRAPH_PAGES } from '../../api/storage-graph-types';
import { graphHash } from '../../routes';
import { useSiteAccess } from '../live-change/use-live-change';

export interface GraphPick {
  /** The list shows the ticks of the graph instead of those of publishing. */
  on: boolean;
  pages: readonly string[];
  full: boolean;
  start: () => void;
  stop: () => void;
  clear: () => void;
  toggle: (id: string) => void;
  /** The address of the graph of the chosen pages; null while none is chosen. */
  href: string | null;
}

interface Chosen {
  on: boolean;
  pages: readonly string[];
}

const NONE: Chosen = { on: false, pages: [] };
const chosenBySite = new Map<string, Chosen>();

function toggled(pages: readonly string[], id: string): readonly string[] {
  if (pages.includes(id)) return pages.filter((page) => page !== id);
  return pages.length < MAX_GRAPH_PAGES ? [...pages, id] : pages;
}

/** Null: the account may not inspect the storage of this site. `channel`: the one the graph opens on. */
export function useGraphPick(siteId: string, channel: 'live' | 'preview'): GraphPick | null {
  const access = useSiteAccess(siteId);
  const [chosen, setChosen] = useState<Chosen>(chosenBySite.get(siteId) ?? NONE);
  const change = (next: Chosen) => {
    chosenBySite.set(siteId, next);
    setChosen(next);
  };
  if (!access?.actions['storage.inspect']) return null;
  const pages = [...chosen.pages];
  return {
    ...chosen,
    full: pages.length >= MAX_GRAPH_PAGES,
    start: () => change({ on: true, pages }),
    stop: () => change(NONE),
    clear: () => change({ on: true, pages: [] }),
    toggle: (id) => change({ on: true, pages: toggled(pages, id) }),
    href: pages.length === 0 ? null : graphHash(siteId, { pages, channel, at: null, diff: false }),
  };
}
