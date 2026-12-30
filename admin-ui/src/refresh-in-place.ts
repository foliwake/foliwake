// The settings read again while a screen stays as it is, with what somebody typed on it. An ordinary reload draws the
// screen anew when the settings are at another revision (its key in App.tsx), and a form in it starts from the file.
import { useCallback, useRef, useState } from 'react';

import type { AdminApi } from './api/client';
import type { CdnProvidersView, PluginRegistryView, ProjectView, SiteView } from './api/types';
import type { StartRead } from './site-reads';

const NO_PLUGINS: PluginRegistryView = { plugins: [], planned: [] };

export interface Installation {
  project: ProjectView;
  plugins: PluginRegistryView;
  cdn: CdnProvidersView;
}

export async function readInstallation(api: AdminApi): Promise<Installation> {
  const project = await api.project();
  // A server without content-source integration has no plugin registry (501); don't ask it.
  const hasSources = project.features?.sourceIntegration !== false;
  const [plugins, cdn] = await Promise.all([hasSources ? api.plugins() : NO_PLUGINS, api.cdnProviders()]);
  return { project, plugins, cdn };
}

interface Shown {
  /** Of the settings that are loaded. */
  revision: string | null;
  /** Numbers the reads of the site, together with the ordinary reloads (loaded-site.ts). */
  startRead: StartRead;
}

/**
 * `shownRevision`: the revision the screen was drawn for, for its key. `show` takes everything that was read at
 * once, so the screen never sees a site of other settings. False: another site is open by now, or was read again
 * since, and nothing was shown.
 */
export function useRefreshInPlace(
  api: AdminApi,
  shown: Shown,
  show: (read: Installation & { site: SiteView }) => void,
) {
  const [kept, setKept] = useState<{ revision: string | null; as: string | null } | null>(null);
  const shownRevision = kept !== null && kept.revision === shown.revision ? kept.as : shown.revision;
  const latest = useRef({ shownRevision, show });
  latest.current = { shownRevision, show };
  const { startRead } = shown;
  const refreshInPlace = useCallback(
    async (siteId: string): Promise<boolean> => {
      const isLatest = startRead(siteId);
      if (isLatest === null) return false;
      const all = async () => ({ ...(await readInstallation(api)), site: await api.site(siteId) });
      const read = await all().catch((error: unknown) => {
        if (isLatest()) throw error;
        return null;
      });
      if (read === null || !isLatest()) return false;
      const now = latest.current;
      setKept({ revision: read.project.revision, as: now.shownRevision });
      now.show(read);
      return true;
    },
    [api, startRead],
  );
  return { shownRevision, refreshInPlace };
}
