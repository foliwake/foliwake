// What Installation › Sites says about each site: live (version and pages), what waits to be published,
// and when it was last published, read from each site's release view (one request per site).
import { useEffect, useState } from 'react';

import type { AdminApi } from '../../api/client';
import type { ReleaseView } from '../../api/types';
import { livePagesOf } from '../path/live-pages';

export interface SiteFacts {
  live: { generation: number; pages: number; at: string } | null;
  /** Pages that differ between preview and live. */
  waiting: number;
}

export type FactsById = Record<string, SiteFacts | { error: string } | undefined>;

export function factsOf(view: ReleaseView): SiteFacts | { error: string } {
  if (!view.available) return { error: view.reason };
  // The empty version a site is made with is not «live» to anybody.
  const live =
    view.live && livePagesOf(view) > 0
      ? { generation: view.live.generation, pages: view.live.pages, at: view.live.at }
      : null;
  return { live, waiting: view.pages.filter((p) => p.selectable).length };
}

async function readFacts(api: AdminApi, siteId: string): Promise<SiteFacts | { error: string }> {
  try {
    return factsOf(await api.release(siteId));
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Not read.' };
  }
}

/** The facts of every site, read once per list of sites. */
export function useSiteFacts(api: AdminApi, siteIds: readonly string[]): FactsById {
  const [facts, setFacts] = useState<FactsById>({});
  const key = siteIds.join('\n');
  useEffect(() => {
    let active = true;
    for (const id of key ? key.split('\n') : []) {
      void readFacts(api, id).then((value) => active && setFacts((current) => ({ ...current, [id]: value })));
    }
    return () => {
      active = false;
    };
  }, [api, key]);
  return facts;
}
