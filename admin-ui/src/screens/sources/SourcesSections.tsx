// Sections of the Sources screen below the list of sources.
import { Info } from 'lucide-react';
import { useState } from 'react';

import { useApp } from '../../app-context';
import type { SiteView } from '../../api/types';
import { JobRow } from '../../components/job-row';
import { CheckResultView } from '../../components/save';
import type { Operations } from '../../operations';
import { siteHash } from '../../routes';
import { IdentityPanel, SeparationNote, checkKey, useDisclosure } from '../shared';
import { NOTHING_SENT_REASON, waitingForPush } from './cli-push';
import { DisabledSourcesNote } from './disabled-note';
import { PluginCatalog } from './PluginCatalog';

import { ICON } from '@/components/icons';
import { buttonVariants } from '@/components/ui/button';
import { disclosureClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

/** "Update preview" of the whole site (the same operation as on Pages) and the note on source previews. */
export function UpdatePreviewCallout({ site, ops }: { site: SiteView; ops: Operations }) {
  const { api, sourcesAvailable } = useApp();
  // "Update preview" here is the same operation as on Pages: every enabled snapshot source is fetched first.
  const [followedId, setFollowedId] = useState<string | null>(null);
  const runningPreview =
    ops.jobs.find((j) => j.kind === 'preview' && j.state === 'running' && j.sources.length !== 1) ?? null;
  const followedPreview = ops.jobs.find((j) => j.id === followedId) ?? null;
  // A source waiting for its first push has nothing to fetch: the preview would only fail on it.
  const waiting = waitingForPush(site.sources).length > 0;
  const startPreview = () => {
    const snapshot = site.sources
      .filter((s) => s.mode === 'snapshot' && s.enabled && s.states.plugin === 'installed')
      .map((s) => s.id);
    void ops
      .start(() => api.preview(site.id, null, snapshot, 'site'))
      .then((job) => {
        if (job) setFollowedId(job.id);
      });
  };
  return (
    <>
      <section
        className="bg-accent border-primary/40 my-5 grid gap-2 rounded-r-lg border-l-4 px-5 py-4 [&_h2]:text-base"
        data-testid="update-preview-callout"
        aria-labelledby="update-preview-title"
      >
        <h2 id="update-preview-title">Ready to see your changes?</h2>
        <p>
          Update the website preview to bring in changes from all enabled sources
          {site.sources.some((s) => s.mode === 'working-folder')
            ? ' (Markdown folders are read as the preview is prepared)'
            : ''}
          . Live does not change until you publish on <a href={siteHash(site.id, 'pages')}>Pages</a>.
        </p>
        <button
          type="button"
          className={cn(buttonVariants({ variant: 'outline' }), 'w-fit')}
          disabled={Boolean(site.problem) || !sourcesAvailable || waiting || runningPreview !== null}
          aria-describedby={waiting ? 'update-preview-waiting' : undefined}
          onClick={startPreview}
        >
          {runningPreview ? 'Updating the preview…' : 'Update preview'}
        </button>
        {waiting ? (
          <p id="update-preview-waiting" className="text-muted-foreground text-xs">
            {NOTHING_SENT_REASON}
          </p>
        ) : null}
        <DisabledSourcesNote siteId={site.id} sources={site.sources} />
        {followedPreview ? (
          <JobRow
            job={followedPreview}
            jobs={ops.jobs}
            onCancel={(j) => void ops.cancel(j)}
            testId="sources-preview-job"
          />
        ) : null}
      </section>
      {site.sources.some((s) => s.mode === 'snapshot') ? (
        <p className="text-muted-foreground text-xs" data-testid="sync-preview-note">
          <strong>Update source preview</strong> fetches that source and prepares its pages again. Pages from other
          sources keep what was prepared for them before, including changes not yet published; live does not change.
        </p>
      ) : null}
    </>
  );
}

/** "Plugins and troubleshooting": read-only checks of every connection, guidance and the plugin catalogue. */
export function SourcesMore({ site }: { site: SiteView }) {
  const app = useApp();
  const { api, checks, runCheck, reloadSite, sourcesAvailable } = app;
  const [checking, setChecking] = useState(false);
  const [moreOpen, setMoreOpen] = useDisclosure('sources:more');

  // Read-only checks of every connection (formerly on the overview); nothing is written, synced or published.
  const checkAll = async () => {
    setChecking(true);
    const runs: Promise<void>[] = [
      runCheck(checkKey(site.id, 'repository'), () => api.checkRepository(site.id)),
      runCheck(checkKey(site.id, 'storage-access'), () => api.checkStorageAccess(site.id)),
    ];
    for (const source of site.sources) {
      if (sourcesAvailable && source.states.plugin === 'installed' && source.enabled)
        runs.push(runCheck(checkKey(site.id, `source:${source.id}`), () => api.checkSource(site.id, source.id)));
    }
    await Promise.all(runs);
    await reloadSite();
    setChecking(false);
    app.toast('Read-only checks finished. Nothing was written, fetched or published.');
  };
  const siteChecks = (['repository', 'storage-access'] as const).filter((k) => checks[checkKey(site.id, k)]);

  return (
    <details
      className={cn(disclosureClass, 'mt-8 border-t pt-4')}
      data-testid="sources-more"
      open={moreOpen}
      onToggle={(e) => setMoreOpen(e.currentTarget.open)}
    >
      <summary>Plugins and troubleshooting</summary>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          onClick={() => void checkAll()}
          disabled={checking || Boolean(site.problem)}
        >
          <ICON.check aria-hidden="true" />
          {checking ? 'Checking…' : 'Check connections'}
        </button>
        <span className="text-muted-foreground text-xs">
          Read-only: checks the frontend repository, storage access and every source. Nothing is fetched, written or
          published.
        </span>
      </div>
      {siteChecks.length > 0 ? (
        <section className="mt-6 grid gap-2 [&_h3]:mt-2" aria-label="Other connection checks">
          {siteChecks.map((k) => (
            <div key={k}>
              <h3>{k === 'repository' ? 'Frontend repository' : 'Storage access'}</h3>
              <CheckResultView run={checks[checkKey(site.id, k)]} currentRevision={app.project.revision} />
            </div>
          ))}
        </section>
      ) : null}
      {site.sources.length > 0 ? (
        <p className="text-muted-foreground" data-testid="removal-guidance">
          Removing or renaming a source is done with the CLI (edit the configuration file). A source with bound pages
          can never be removed or renamed — disable it instead.
        </p>
      ) : null}
      <div className="bg-info-surface flex items-start gap-3 rounded-lg p-3 text-sm">
        <Info className="size-4 shrink-0" aria-hidden="true" />
        <p>
          <strong>Paths are on the server.</strong> A Markdown folder is read on the machine running Foliwake; in
          Docker, mount the folder and enter the container path. Configured, connection checked, content fetched and
          preview prepared are separate facts: a saved setting is not a working connection, and a passed check is not
          fetched content.
        </p>
      </div>
      {site.identity ? <IdentityPanel identity={site.identity} /> : null}
      <SeparationNote />
      {sourcesAvailable ? <PluginCatalog /> : null}
    </details>
  );
}
