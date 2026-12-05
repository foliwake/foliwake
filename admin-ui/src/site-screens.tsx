// Which screen a route opens, and its name for the document title.
import type { SiteView } from './api/types';
import { ACTIVITY_TAB, SECTIONS, SETTINGS_TABS, type Route } from './routes';
import { ActivityScreen } from './screens/Activity';
import { FrontendScreen } from './screens/Frontend';
import { HistoryScreen } from './screens/history/HistoryScreen';
import { PagesScreen } from './screens/pages/PagesScreen';
import { SettingsScreen } from './screens/Settings';
import { SourcesScreen } from './screens/sources';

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
  if (route.section === 'history' && route.sub === ACTIVITY_TAB) return 'Activity';
  if (route.section === 'settings' && route.sub && route.sub in SETTINGS_TABS) {
    return SETTINGS_TABS[route.sub as keyof typeof SETTINGS_TABS];
  }
  return SECTIONS[route.section];
}

export function SiteScreen({ route, site }: { route: SiteRoute; site: SiteView }) {
  switch (route.section) {
    case 'pages':
      return <PagesScreen site={site} pageId={route.sub} />;
    case 'sources':
      return <SourcesScreen site={site} focus={route.sub} />;
    case 'code':
      return <FrontendScreen site={site} />;
    case 'history':
      if (route.sub === ACTIVITY_TAB) return <ActivityScreen site={site} />;
      return <HistoryScreen site={site} release={route.sub} />;
    case 'settings':
      return <SettingsScreen site={site} tab={route.sub} />;
  }
}
