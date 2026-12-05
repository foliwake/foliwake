// Sources: where the content comes from. One list, a row per source with its name, one subtitle line and
// the first leg of the strip with one status (SourceList.tsx); its actions are under ⋯, and what needs the
// reader is said once, under its row. There is no filled primary: updating every source is on Pages. A
// source opens in a drawer (#/sites/<site>/sources/<sourceId>): a status view with the folded Details
// (connection checks, fetch-only and diagnostics), and Edit settings on demand. Opening or closing the drawer
// changes nothing on the server.
//
// Content sources: a site-scoped list rendered from the plugin registry.
// Forms come from each plugin's declarative configSchema / credentialSchema
// via the engine-owned SchemaFields controls — no per-provider code here.
// Removing a source stays CLI-only (Q2 working answer); operator-only settings are shown read-only.
import { Info } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { useApp } from '../../app-context';
import { isInstalled, type ReleaseView, type SiteView, type SourceView } from '../../api/types';
import { SiteSavedNotice } from '../../components/save';
import { useOperations } from '../../operations';
import { siteHash } from '../../routes';
import { ProblemNotice, SiteDiagnostics } from '../shared';
import { SourceDrawer } from './SourceDrawer';
import { SourceList } from './SourceList';
import { cardJob } from './source-failure';
import { SourcesMore } from './SourcesSections';
import { focusOpener, useSourceDrawer } from './useSourceDrawer';

import { ICON } from '@/components/icons';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { buttonVariants } from '@/components/ui/button';
import { linkClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export function SourcesScreen({ site, focus = null }: { site: SiteView; focus?: string | null }) {
  const drawer = useSourceDrawer(site, focus);
  const { adding, opener, drawerSource, openSource, closeSource, openNew, closeNew, drawerOpen } = drawer;
  const app = useApp();
  const { plugins, api, reloadSite, sourcesAvailable, sourcesReason } = app;
  const [release, setRelease] = useState<ReleaseView | null>(null);
  const loadRelease = useCallback(async () => {
    try {
      setRelease(await api.release(site.id));
    } catch {
      setRelease(null);
    }
  }, [api, site.id]);
  // Explicit updates of a source; the source states and the preview are re-read when one finishes.
  const ops = useOperations(site.id, () => {
    void reloadSite();
    void loadRelease();
  });
  useEffect(() => {
    if (!site.problem) void loadRelease();
  }, [loadRelease, site.problem]);
  const installed = plugins.plugins.filter(isInstalled);
  const view = release && release.available ? release : null;
  // A running or finished update is shown once: in the drawer while it is open for its source, else in the row.
  const jobOf = (source: SourceView) => (drawerSource?.id === source.id ? null : cardJob(ops, source));

  return (
    <div className="grid gap-4">
      <PageHeader
        title="Sources"
        actions={
          <button
            type="button"
            className={buttonVariants({ variant: 'outline' })}
            onClick={openNew}
            disabled={drawerOpen || !sourcesAvailable || installed.length === 0}
          >
            <ICON.add aria-hidden="true" />
            Add source
          </button>
        }
      />
      <ProblemNotice site={site} />
      <SiteSavedNotice siteId={site.id} />
      {ops.error && !drawerOpen ? (
        <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert" data-testid="operation-error">
          <p>{ops.error}</p>
        </div>
      ) : null}
      <SiteDiagnostics site={site} />
      {!sourcesAvailable ? <SourcesUnavailable reason={sourcesReason} /> : null}
      {site.sources.length === 0 ? (
        <EmptyState icon={ICON.source} tone="quiet">
          This site has no content sources.
        </EmptyState>
      ) : (
        <SourceList site={site} view={view} ops={ops} jobOf={jobOf} open={openSource} focus={focus} />
      )}
      <p className="text-muted-foreground text-[0.8125rem]" data-testid="update-all-note">
        Update every source at once from{' '}
        <a className={cn(linkClass, 'underline')} href={siteHash(site.id, 'pages')}>
          Pages
        </a>
        .
      </p>
      <SourcesMore site={site} />

      {drawerSource ? (
        <SourceDrawer
          key={drawerSource.id}
          site={site}
          source={drawerSource}
          view={view}
          ops={ops}
          mode={drawer.mode}
          setMode={drawer.setMode}
          onClose={closeSource}
          onSaved={(id) => {
            opener.current = null;
            focusOpener(null, id);
          }}
        />
      ) : adding ? (
        <SourceDrawer
          key="__new__"
          site={site}
          source={null}
          view={view}
          ops={ops}
          onClose={closeNew}
          onSaved={(id) => focusOpener(null, id)}
        />
      ) : null}
    </div>
  );
}

function SourcesUnavailable({ reason }: { reason: string | null | undefined }) {
  return (
    <div className="bg-info-surface flex items-start gap-3 rounded-lg p-3 text-sm" data-testid="sources-unavailable">
      <Info className="size-4 shrink-0" aria-hidden="true" />
      <p>
        <strong>Content-source plugins are not available on this server.</strong> {reason} Connection checks, adding
        sources and the plugin catalog are disabled.
      </p>
    </div>
  );
}
