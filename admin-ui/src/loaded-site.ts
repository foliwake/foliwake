// The open site as it was read, and the settings it was read with: a screen is drawn only for the settings of now.
import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError, type AdminApi } from './api/client';
import type { SiteView } from './api/types';
import { siteReads } from './site-reads';

interface Wanted {
  siteId: string | null;
  /** Of the settings that are loaded. */
  revision: string | null;
  isReady: boolean;
}

interface Loaded {
  site: SiteView;
  revision: string | null;
}

function textOf(error: unknown, siteId: string): string {
  if (error instanceof ApiError && error.code === 'SITE_UNKNOWN') {
    return `There is no site “${siteId}” in this configuration.`;
  }
  return error instanceof Error ? error.message : 'Could not load this site.';
}

export function useLoadedSite(api: AdminApi, { siteId, revision, isReady }: Wanted) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [siteError, setSiteError] = useState<string | null>(null);
  const isLoaded = loaded !== null && loaded.site.id === siteId && loaded.revision === revision;
  const latest = useRef({ siteId, revision, isLoaded });
  latest.current = { siteId, revision, isLoaded };
  const [startRead] = useState(() => siteReads(() => latest.current.siteId));

  const show = useCallback((site: SiteView, of: string | null) => {
    setLoaded({ site, revision: of });
    setSiteError(null);
  }, []);

  const reloadSite = useCallback(async () => {
    const isLatest = startRead(siteId);
    if (isLatest === null) return;
    if (!siteId) {
      setLoaded(null);
      setSiteError(null);
      return;
    }
    const of = latest.current.revision;
    try {
      const site = await api.site(siteId);
      if (isLatest()) show(site, of);
    } catch (error) {
      if (!isLatest()) return;
      setLoaded(null);
      setSiteError(textOf(error, siteId));
    }
  }, [api, siteId, show, startRead]);

  useEffect(() => {
    // Shown with these settings already (refresh-in-place.ts): a second read could fail, and take the screen away with
    // what is typed on it.
    if (!isReady || latest.current.isLoaded) return;
    setLoaded((current) => (current?.site.id === siteId ? current : null));
    void reloadSite();
  }, [isReady, reloadSite, revision, siteId]);

  return { site: isLoaded ? loaded.site : null, siteError, reloadSite, show, shown: { revision, startRead } };
}
