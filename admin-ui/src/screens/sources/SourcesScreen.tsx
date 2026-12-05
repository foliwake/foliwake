// Sources: where the content comes from. The list leads with the provider,
// the paths a source supplies, its last successful content update and any
// issue; "Update this source" is separate from "Configure". A source opens
// in a drawer (#/sites/<site>/sources/<sourceId>): its content, the source
// preview action, its settings, and a closed "Connection and troubleshooting"
// disclosure with connection checks, fetch-only and diagnostics. Opening or
// closing the drawer changes nothing on the server.
//
// Content sources: a site-scoped list rendered from the plugin registry.
// Forms come from each plugin's declarative configSchema / credentialSchema
// via the engine-owned SchemaFields controls — no per-provider code here.
// Removing a source stays CLI-only (Q2 working answer); operator-only settings are shown read-only.
import { Info } from 'lucide-react';
import { useCallback, useEffect, useId, useState, type MouseEvent } from 'react';

import { useApp } from '../../app-context';
import { isInstalled, type PluginDescriptor, type ReleaseView, type SiteView, type SourceView } from '../../api/types';
import { JobRow } from '../../components/job-row';
import { SiteSavedNotice } from '../../components/save';
import { type Operations, useOperations } from '../../operations';
import { ProblemNotice, SiteDiagnostics, pluginName } from '../shared';
import { awaitingPush } from './cli-push';
import { PushEmptyState } from './PushEmptyState';
import { SourceDrawer } from './SourceDrawer';
import { PauseOffer } from './SourceSwitch';
import { cardJob } from './source-failure';
import { SourceIssues, SourceStatus } from './SourceFacts';
import { SourcesMore, UpdatePreviewCallout } from './SourcesSections';
import { pageCount, type View } from './source-status';
import { focusOpener, useSourceDrawer } from './useSourceDrawer';

import { ICON } from '@/components/icons';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { SourceIcon } from '@/components/source-icon';
import { buttonVariants } from '@/components/ui/button';
import { panelClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export function SourcesScreen({ site, focus = null }: { site: SiteView; focus?: string | null }) {
  const { adding, opener, drawerSource, openSource, closeSource, openNew, closeNew, drawerOpen } = useSourceDrawer(
    site,
    focus,
  );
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
  // Explicit syncs and source previews; the source states and the preview are re-read when one finishes.
  const ops = useOperations(site.id, () => {
    void reloadSite();
    void loadRelease();
  });
  useEffect(() => {
    if (!site.problem) void loadRelease();
  }, [loadRelease, site.problem]);
  const installed = plugins.plugins.filter(isInstalled);
  const view = release && release.available ? release : null;

  return (
    <div className="grid gap-4">
      <PageHeader
        title="Sources"
        description="Where your original content lives."
        actions={
          <button
            type="button"
            className={buttonVariants()}
            onClick={openNew}
            disabled={drawerOpen || !sourcesAvailable || installed.length === 0}
          >
            <ICON.add aria-hidden="true" />
            Add a source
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
      {!sourcesAvailable ? (
        <div className="grid gap-2" data-testid="sources-unavailable">
          <div className="bg-info-surface flex items-start gap-3 rounded-lg p-3 text-sm">
            <Info className="size-4 shrink-0" aria-hidden="true" />
            <p>
              <strong>Content-source plugins are not available on this server.</strong> {sourcesReason} Connection
              checks, adding sources and the plugin catalog are disabled.
            </p>
          </div>
        </div>
      ) : null}
      <div className="grid min-w-0 gap-4">
        {site.sources.length === 0 ? (
          <EmptyState icon={ICON.source} tone="quiet">
            This site has no content sources.
          </EmptyState>
        ) : null}
        {site.sources.map((source) => (
          <SourceCard
            key={source.id}
            site={site}
            source={source}
            installed={installed}
            view={view}
            ops={ops}
            focus={focus}
            drawerSource={drawerSource}
            openSource={openSource}
          />
        ))}
      </div>
      <UpdatePreviewCallout site={site} ops={ops} />
      <SourcesMore site={site} />

      {drawerSource ? (
        <SourceDrawer
          key={drawerSource.id}
          site={site}
          source={drawerSource}
          view={view}
          ops={ops}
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

/** One source in the list: provider, page paths, status, its preview action and its issues. */
function SourceCard({
  site,
  source,
  installed,
  view,
  ops,
  focus,
  drawerSource,
  openSource,
}: {
  site: SiteView;
  source: SourceView;
  installed: PluginDescriptor[];
  view: View | null;
  ops: Operations;
  focus: string | null;
  drawerSource: SourceView | null;
  openSource: (id: string, event?: MouseEvent<HTMLElement>) => void;
}) {
  const { plugins, api, sourcesAvailable } = useApp();
  const plugin = installed.find((p) => p.id === source.plugin);
  const canRun = sourcesAvailable && source.states.plugin === 'installed' && !site.problem;
  const job = cardJob(ops, source);
  const jobShown = job !== null && drawerSource?.id !== source.id;
  const waiting = awaitingPush(source);
  const waitingId = useId();
  return (
    <article
      className={cn(panelClass, focus === source.id && 'border-primary')}
      key={source.id}
      id={`source-${source.id}`}
      data-source={source.id}
      aria-labelledby={`source-${source.id}-title`}
    >
      <div className="grid items-start gap-4 md:grid-cols-[auto_minmax(0,1.2fr)_minmax(0,1.3fr)_auto]">
        <span
          className="bg-muted text-muted-foreground mt-0.5 grid size-9 shrink-0 place-items-center rounded-md border"
          aria-hidden="true"
        >
          <SourceIcon source={source} />
        </span>
        <div className="min-w-0 [&_h2]:text-base">
          <h2 id={`source-${source.id}-title`}>
            <button
              type="button"
              className="hover:text-primary cursor-pointer text-left wrap-anywhere hover:underline"
              data-open-source={source.id}
              aria-haspopup="dialog"
              onClick={(e) => openSource(source.id, e)}
            >
              {source.displayName}
            </button>
          </h2>
          <p className="text-muted-foreground mt-1 text-xs" data-slot="source-meta">
            {plugin ? plugin.displayName : pluginName(plugins, source.plugin)}
            {view ? ` · ${pageCount(view, source.id)}` : ''}
          </p>
          <p className="text-muted-foreground mt-1 text-xs">
            {source.owns.map((o, i) => (
              <span key={o}>
                {i > 0 ? ', ' : ''}
                <code>{o}</code>
              </span>
            ))}
          </p>
        </div>
        <SourceStatus source={source} view={view} testId={`status-${source.id}`} />
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          {source.mode === 'snapshot' ? (
            <button
              type="button"
              className={buttonVariants()}
              disabled={!canRun || !source.enabled || waiting || ops.runningFor(source.id) !== null}
              aria-describedby={waiting ? waitingId : undefined}
              onClick={() => void ops.start(() => api.preview(site.id, null, [source.id]))}
              aria-label={`Update this source: ${source.displayName}`}
            >
              <ICON.take aria-hidden="true" />
              Update this source
            </button>
          ) : null}
          <button
            type="button"
            className={buttonVariants({ variant: 'outline' })}
            aria-haspopup="dialog"
            onClick={(e) => openSource(source.id, e)}
          >
            Configure<span className="sr-only"> {source.displayName}</span>
          </button>
        </div>
      </div>
      {waiting ? <PushEmptyState source={source} id={waitingId} /> : null}
      <SourceIssues source={source} testId={`issues-${source.id}`} syncShown={jobShown && job?.state === 'failed'} />
      <PauseOffer site={site} source={source} />
      {/* A running or finished job is shown once: in the drawer while it is open for this source, otherwise here. */}
      {job && jobShown ? <JobRow job={job} onCancel={(j) => void ops.cancel(j)} testId={`sync-${source.id}`} /> : null}
    </article>
  );
}
