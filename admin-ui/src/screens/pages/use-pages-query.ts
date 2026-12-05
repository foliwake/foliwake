// What the Pages list shows: Tree | List (remembered per site in this browser; Tree by default above
// TREE_FROM pages), All | To publish, a source and the search.
import { useCallback, useEffect, useState } from 'react';

import { type PagesQuery, TREE_FROM } from './use-pages-data';

const VIEW_KEY = (siteId: string) => `foliwake:pages-view:${siteId}`;

/** The view chosen for a site in this browser (null: none, or storage unavailable). */
export function readViewChoice(siteId: string): 'list' | 'tree' | null {
  try {
    const value = window.localStorage.getItem(VIEW_KEY(siteId));
    return value === 'list' || value === 'tree' ? value : null;
  } catch {
    return null;
  }
}

function writeViewChoice(siteId: string, mode: 'list' | 'tree'): void {
  try {
    window.localStorage.setItem(VIEW_KEY(siteId), mode);
  } catch {
    // Storage blocked (private window, policy): the choice lasts for this visit only.
  }
}

/** `pages`: the site's page count once known (it decides the default view). */
export function usePagesQuery(siteId: string, pages: number | null) {
  const [chosen, setChosen] = useState<'list' | 'tree' | null>(null);
  const [rest, setRest] = useState<Omit<PagesQuery, 'view'>>({ filter: 'all', query: '', source: '' });
  useEffect(() => {
    setChosen(readViewChoice(siteId));
    setRest({ filter: 'all', query: '', source: '' });
  }, [siteId]);
  const view = chosen ?? ((pages ?? 0) > TREE_FROM ? 'tree' : 'list');
  const setQuery = useCallback(
    (next: Partial<PagesQuery>) => {
      if (next.view) {
        setChosen(next.view);
        writeViewChoice(siteId, next.view);
      }
      const { view: _view, ...others } = next;
      if (Object.keys(others).length) setRest((current) => ({ ...current, ...others }));
    },
    [siteId],
  );
  return { query: { view, ...rest }, setQuery };
}
