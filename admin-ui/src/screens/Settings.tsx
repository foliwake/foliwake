// Settings: summaries first, then focused editing. Each tab is the existing
// form (Addresses, Storage, Delivery/CDN, Media), unchanged in behaviour: it
// saves the whole site entry through useSiteForm (PUT site is replace-by-key),
// keeps bound fields read-only, refuses stale drafts (409) and asks for impact
// confirmation where the server requires it. The configuration file and its
// revision are under Technical details. ("How this site works" is on Overview.)
import type { ReactNode } from 'react';

import type { SiteView } from '../api/types';
import { useApp } from '../app-context';
import { SiteSavedNotice } from '../components/save';
import { SETTINGS_TABS, siteHash, type SettingsTab } from '../routes';
import { AddressesScreen } from './Addresses';
import { CdnScreen } from './Cdn';
import { MediaScreen } from './Media';
import { PreviewTokenSection } from './preview-token';
import { StorageScreen } from './Storage';
import { ProblemNotice, bindingBadge } from './shared';

import { ICON } from '@/components/icons';
import { PageHeader } from '@/components/page-header';
import { TitleIcon } from '@/components/title-icon';
import { Badge } from '@/components/ui/badge';
import { disclosureClass, monoClass, panelClass, reviewListClass } from '@/lib/classes';
import { shortRevision } from '@/lib/format';
import { cn } from '@/lib/utils';

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}

export function SettingsScreen({ site, tab }: { site: SiteView; tab: string | null }) {
  const current = tab && tab in SETTINGS_TABS ? (tab as SettingsTab) : null;
  if (!current) return <SettingsSummary site={site} />;
  return (
    <>
      <nav className="mb-6 flex gap-1 overflow-x-auto border-b" aria-label="Settings">
        <a className={tabClass} href={siteHash(site.id, 'settings')}>
          All settings
        </a>
        {(Object.keys(SETTINGS_TABS) as SettingsTab[]).map((key) => (
          <a key={key} className={cn(tabClass, 'inline-flex items-center gap-2')} href={siteHash(site.id, 'settings', key)} aria-current={key === current ? 'page' : undefined}>
            <TitleIcon icon={TAB_ICON[key]} className="size-4 text-current" />
            {SETTINGS_TABS[key]}
          </a>
        ))}
      </nav>
      {current === 'addresses' ? <AddressesScreen site={site} /> : current === 'storage' ? <StorageScreen site={site} /> : current === 'delivery' ? <CdnScreen site={site} /> : <MediaScreen site={site} />}
    </>
  );
}

const tabClass = cn(
  'text-muted-foreground hover:text-foreground -mb-px border-b-2 border-transparent px-3 py-2 text-sm font-medium whitespace-nowrap',
  'aria-[current=page]:border-primary aria-[current=page]:text-foreground',
);

const TAB_ICON = { addresses: ICON.addresses, storage: ICON.storage, delivery: ICON.cache, media: ICON.media } as const satisfies Record<SettingsTab, unknown>;

function SummaryCard({ site, tab, children, status }: { site: SiteView; tab: SettingsTab; children: ReactNode; status: ReactNode }) {
  return (
    <a
      className="bg-card hover:border-primary/60 hover:bg-accent/30 grid content-start gap-3 rounded-xl border p-5 shadow-xs transition-colors"
      href={siteHash(site.id, 'settings', tab)}
      data-settings={tab}
    >
      <h2 className="flex items-center gap-2 font-semibold">
        <TitleIcon icon={TAB_ICON[tab]} />
        {SETTINGS_TABS[tab]}
      </h2>
      <div className="grid gap-1 text-sm">{children}</div>
      <div>{status}</div>
    </a>
  );
}

function SettingsSummary({ site }: { site: SiteView }) {
  const { project, cdn } = useApp();
  const raw = site.raw;
  const live = site.addresses?.liveHosts ?? raw.liveHosts ?? [];
  const preview = site.addresses?.previewBaseHost ?? raw.previewBaseHost ?? null;
  const missing = [site.credentials.accessKey, site.credentials.secretKey].filter((c) => c?.status === 'missing');
  const cache = cdn.current !== 'none' ? cdn.providers.find((p) => p.id === cdn.current) : undefined;
  return (
    <>
      <PageHeader title="Settings" description="How this website is addressed, stored and delivered. Kept out of the publishing flow." />
      <ProblemNotice site={site} />
      <SiteSavedNotice siteId={site.id} />
      <div className="grid gap-4 md:grid-cols-2">
        <SummaryCard
          site={site}
          tab="addresses"
          status={<Badge variant="neutral">{raw.previewTokenEnv ? 'Preview password configured' : 'No preview password'}</Badge>}
        >
          <p>
            Live: <span className={monoClass}>{live.join(', ') || 'not set'}</span>
          </p>
          <p>
            Preview: <span className={monoClass}>{preview ?? 'not set'}</span>
          </p>
          <p className="text-muted-foreground text-xs">Configured addresses; Foliwake does not verify DNS or TLS.</p>
        </SummaryCard>
        <SummaryCard site={site} tab="storage" status={missing.length ? <Badge variant="warning">Credential variable missing</Badge> : bindingBadge(site)}>
          <p>
            {hostOf(raw.storage.endpoint)} · bucket <span className={monoClass}>{raw.storage.bucket}</span>
          </p>
          <p className="text-muted-foreground text-xs">S3-compatible storage of the published website.</p>
        </SummaryCard>
        <SummaryCard site={site} tab="delivery" status={<Badge variant="neutral">{cache ? 'Cache configured' : 'No cache'}</Badge>}>
          <p>{cache ? `${cache.displayName} in front of the live origin` : 'Visitors are served by the Foliwake origin directly.'}</p>
          <p className="text-muted-foreground text-xs">{cache ? 'Configured, not verified by this page.' : 'No cache update is needed after publishing.'}</p>
        </SummaryCard>
        <SummaryCard
          site={site}
          tab="media"
          status={<Badge variant="neutral">{raw.media?.resize === 'cdn' ? 'Resized by a CDN' : 'Resized by Foliwake'}</Badge>}
        >
          <p>
            {raw.media?.resize === 'cdn'
              ? 'Each image is stored once; a CDN makes the smaller widths for live pages.'
              : 'Image variants are generated when pages are prepared and stored with the published website.'}
          </p>
        </SummaryCard>
      </div>
      {raw.previewTokenEnv ? <PreviewTokenSection site={site} /> : null}
      <details className={cn(panelClass, disclosureClass, 'mt-4')} data-testid="settings-technical">
        <summary>Technical details</summary>
        <dl className={reviewListClass}>
          <div>
            <dt>Configuration file</dt>
            <dd className={monoClass} data-testid="config-file">
              {project.configFile}
            </dd>
          </div>
          <div>
            <dt>Revision</dt>
            <dd className={monoClass} title={project.revision ?? undefined} data-testid="config-revision">
              {project.exists ? shortRevision(project.revision) : 'file not created yet'}
            </dd>
          </div>
          <div>
            <dt>Site ID</dt>
            <dd className={monoClass}>{site.id}</dd>
          </div>
          <div>
            <dt>Storage binding</dt>
            <dd>
              {bindingBadge(site)} {site.binding.message ? <small className="text-muted-foreground block text-xs">{site.binding.message}</small> : null}
            </dd>
          </div>
          {site.resolved.stateDir ? (
            <div>
              <dt>State folder</dt>
              <dd className={monoClass}>{site.resolved.stateDir}</dd>
            </div>
          ) : null}
          <div>
            <dt>Listeners</dt>
            <dd>
              live port {project.listeners.livePort ?? 'default'} · preview port {project.listeners.previewPort ?? 'default'} · cache{' '}
              <span className={monoClass}>{project.cacheUrl}</span>
            </dd>
          </div>
          {site.restartHints.length ? (
            <div>
              <dt>Restarts</dt>
              <dd>{site.restartHints.join(' ')}</dd>
            </div>
          ) : null}
        </dl>
      </details>
    </>
  );
}
