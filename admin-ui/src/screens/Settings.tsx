// Settings: one h1 over five tabs (Addresses · Preview token · Storage · Delivery & cache · Images). Each
// panel is the existing form, unchanged in behaviour: it saves the whole site entry through useSiteForm
// (PUT site is replace-by-key), keeps bound fields read-only, refuses stale drafts (409) and asks for
// impact confirmation where the server requires it. Settings without a tab opens Addresses. Feedback stays
// next to the button that caused it; installation-wide settings are on Installation › Sites.
import { useEffect, useRef } from 'react';

import type { SiteView } from '../api/types';
import { SETTINGS_TABS, siteHash, type SettingsTab } from '../routes';
import { AddressesScreen } from './Addresses';
import { CdnScreen } from './Cdn';
import { ImagesScreen } from './Images';
import { PreviewTokenSection } from './preview-token';
import { StorageScreen } from './Storage';
import { ProblemNotice } from './shared';

import { cn } from '@/lib/utils';

const TABS = Object.keys(SETTINGS_TABS) as SettingsTab[];

const tabClass = cn(
  'text-muted-foreground hover:text-foreground -mb-px inline-flex min-h-11 items-center border-b-2 border-transparent px-3',
  'text-sm font-medium whitespace-nowrap aria-[current=page]:border-primary aria-[current=page]:text-foreground',
);

function SettingsTabs({ site, current }: { site: SiteView; current: SettingsTab }) {
  const nav = useRef<HTMLElement>(null);
  // On a phone the strip scrolls: the current tab is brought into view.
  useEffect(() => {
    nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  return (
    <nav ref={nav} className="mb-6 overflow-x-auto border-b" aria-label="Settings sections">
      <ul className="flex gap-1">
        {TABS.map((key) => (
          <li key={key}>
            <a className={tabClass} href={siteHash(site.id, 'settings', key)} aria-current={key === current ? 'page' : undefined}>
              {SETTINGS_TABS[key]}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function Panel({ site, tab }: { site: SiteView; tab: SettingsTab }) {
  switch (tab) {
    case 'addresses':
      return <AddressesScreen site={site} />;
    case 'token':
      return <PreviewTokenSection site={site} />;
    case 'storage':
      return <StorageScreen site={site} />;
    case 'delivery':
      return <CdnScreen site={site} />;
    case 'images':
      return <ImagesScreen site={site} />;
  }
}

export function SettingsScreen({ site, tab }: { site: SiteView; tab: string | null }) {
  const current = tab && tab in SETTINGS_TABS ? (tab as SettingsTab) : 'addresses';
  return (
    <>
      <h1 className="mb-4 text-2xl leading-tight md:text-3xl">Settings</h1>
      <SettingsTabs site={site} current={current} />
      <ProblemNotice site={site} />
      <section aria-labelledby="settings-panel-title" data-tab={current}>
        <h2 id="settings-panel-title" className="sr-only">
          {SETTINGS_TABS[current]}
        </h2>
        <Panel site={site} tab={current} />
      </section>
    </>
  );
}
