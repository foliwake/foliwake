// Sections of the Sources screen below the list of sources.
import { Info } from 'lucide-react';
import { useState } from 'react';

import { useApp } from '../../app-context';
import type { SiteView } from '../../api/types';
import { CheckResultView } from '../../components/save';
import { IdentityPanel, SeparationNote, checkKey, useDisclosure } from '../shared';
import { PluginCatalog } from './PluginCatalog';

import { ICON } from '@/components/icons';
import { buttonVariants } from '@/components/ui/button';
import { disclosureClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

/** "Plugins and troubleshooting": read-only checks of every connection, guidance and the plugin catalogue. */
export function SourcesMore({ site, isRemovalAllowed }: { site: SiteView; isRemovalAllowed: boolean | null }) {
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
          To remove a source for good, take its pages off live and pause it; then choose Remove source… under ⋯. A site
          keeps at least one source: add the new one first. A Markdown folder is not removed this way, and no source is
          ever renamed.{isRemovalAllowed === false ? ' Only an admin of this site can remove a source.' : ''}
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
