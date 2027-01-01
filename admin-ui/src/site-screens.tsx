// Which screen a route opens, and its name for the document title.
import { Suspense, lazy } from 'react';

import type { SiteView } from './api/types';
import { ACTIVITY_TAB, SECTIONS, SETTINGS_TABS, type Route } from './routes';
import { ActivityScreen } from './screens/Activity';
import { CodeScreen } from './screens/code/CodeScreen';
import { HistoryScreen } from './screens/history/HistoryScreen';
import { MediaScreen } from './screens/media/MediaScreen';
import { PagesScreen } from './screens/pages/PagesScreen';
import { RedirectsScreen } from './screens/redirects/RedirectsScreen';
import { SettingsScreen } from './screens/Settings';
import { SourcesScreen } from './screens/sources';

/** Loaded when it is opened: the graph library stays out of the dashboard's first load. */
const StorageGraphScreen = lazy(() => import('./screens/graph/StorageGraphScreen'));

type SiteRoute = Extract<Route, { kind: 'site' }>;

const INSTALLATION_LABELS: Partial<Record<Route['kind'], string>> = {
  setup: 'Add site',
  'installation-sites': 'Sites',
  org: 'Members',
  account: 'Signed-in computers',
};

/** The name of the open screen, for the document title ('' when there is none). */
export function screenLabel(route: Route): string {
  if (route.kind !== 'site') return INSTALLATION_LABELS[route.kind] ?? '';
  if (route.graph) return 'Storage graph';
  if (route.section === 'history' && route.sub === ACTIVITY_TAB) return 'Activity';
  if (route.section === 'settings' && route.sub && route.sub in SETTINGS_TABS) {
    return SETTINGS_TABS[route.sub as keyof typeof SETTINGS_TABS];
  }
  return SECTIONS[route.section];
}

export function SiteScreen({ route, site }: { route: SiteRoute; site: SiteView }) {
  switch (route.section) {
    case 'pages':
      if (route.graph) {
        return (
          <Suspense fallback={<p role="status">Opening the storage graph…</p>}>
            <StorageGraphScreen siteId={site.id} graph={route.graph} />
          </Suspense>
        );
      }
      return <PagesScreen site={site} pageId={route.sub} />;
    case 'redirects':
      return <RedirectsScreen key={site.id} site={site} />;
    case 'media':
      return <MediaScreen key={site.id} siteId={site.id} open={route.sub} noPage={route.noPage ?? null} />;
    case 'sources':
      return <SourcesScreen site={site} focus={route.sub} />;
    case 'code':
      return <CodeScreen site={site} />;
    case 'history':
      if (route.sub === ACTIVITY_TAB) return <ActivityScreen site={site} />;
      return <HistoryScreen site={site} release={route.sub} />;
    case 'settings':
      return <SettingsScreen site={site} tab={route.sub} />;
  }
}
