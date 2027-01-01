// Installation › Sites: every site of this installation with what is live, what waits and when live
// last changed; Add site; and the settings shared by all sites (host patterns, ports, cache), edited
// here (moved from each site's Addresses tab). The configuration file sits under Details.
import { useState, type ReactNode } from 'react';

import { useApp } from '../../app-context';
import type { SiteSummary } from '../../api/types';
import { setupHash, siteHash } from '../../routes';
import { PhoneActionBar } from '../../shell/ActionBar';
import { readLastSite } from '../../shell/site-memory';
import { HostingDomainsForm } from '../addresses-managed';
import { plural } from '../shared';
import { type FactsById, type SiteFacts, useSiteFacts } from './site-facts';
import { SharedSettingsForm } from './SharedSettingsForm';

import { ICON, TONE_ICON } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { linkClass, reviewListClass } from '@/lib/classes';
import { shortRevision } from '@/lib/format';
import { day } from '@/lib/time';
import { cn } from '@/lib/utils';

const quiet = <span className="text-muted-foreground">—</span>;

function hostOf(site: SiteSummary): string {
  return (
    site.addresses?.liveHosts[0] ?? site.liveHosts?.[0] ?? site.addresses?.previewBaseHost ?? site.previewBaseHost ?? ''
  );
}

function Cell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5 text-sm max-md:grid-cols-[7rem_minmax(0,1fr)]">
      <span className="text-muted-foreground text-xs md:sr-only">{label}</span>
      <span>{children}</span>
    </div>
  );
}

function liveText(live: SiteFacts['live']): string {
  if (!live || live.pages === 0) return 'Nothing';
  return `Version ${live.generation} · ${live.pages === null ? 'pages not known' : plural(live.pages, 'page')}`;
}

/** The first version is made with the site: nobody has changed live yet. */
const isChanged = (live: SiteFacts['live']): live is NonNullable<typeof live> => live !== null && live.generation > 1;

function FactCells({ facts }: { facts: SiteFacts }) {
  const { live, waiting } = facts;
  return (
    <>
      <Cell label="Live">{liveText(live)}</Cell>
      <Cell label="Waiting">
        {waiting ? (
          <span className="text-mark font-semibold">{waiting} to publish</span>
        ) : (
          <span className="text-muted-foreground">Nothing</span>
        )}
      </Cell>
      <Cell label="Live changed">
        {isChanged(live) ? day(new Date(live.at)) : <span className="text-muted-foreground">Never</span>}
      </Cell>
    </>
  );
}

function SiteState({ site, facts }: { site: SiteSummary; facts: FactsById[string] }) {
  if (site.problem) {
    return (
      <p className="text-warning flex items-center gap-1.5 text-sm md:col-span-3">
        <TONE_ICON.error className="size-4 shrink-0" aria-hidden="true" />
        Needs attention: {site.problem.message}
      </p>
    );
  }
  if (!facts) return <p className="text-muted-foreground text-sm md:col-span-3">Reading…</p>;
  if ('error' in facts) return <p className="text-muted-foreground text-sm md:col-span-3">Not read: {facts.error}</p>;
  return <FactCells facts={facts} />;
}

/** Site, Live, Waiting, Live changed: the columns of the list (one column on a phone). */
const columnsClass = 'md:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,0.8fr)]';

const rowClass = cn('grid items-center gap-x-4 gap-y-1.5 border-b px-4 py-3 last:border-0', columnsClass);

const headRowClass = cn(
  'text-muted-foreground hidden border-b px-4 py-2 text-xs font-medium md:grid md:gap-x-4',
  columnsClass,
);

const tileClass = cn(
  'bg-primary text-primary-foreground grid size-8 shrink-0 place-items-center',
  'rounded-md font-semibold uppercase',
);

function SiteRow({ site, facts, current }: { site: SiteSummary; facts: FactsById[string]; current: boolean }) {
  return (
    <li className={cn(rowClass, current && 'bg-accent/40')} data-site={site.id}>
      <div className="flex min-w-0 items-center gap-3">
        <span className={tileClass} aria-hidden="true">
          {site.id.slice(0, 1)}
        </span>
        <span className="grid min-w-0">
          <a
            className={cn(linkClass, 'truncate')}
            href={siteHash(site.id, 'pages')}
            aria-current={current ? 'true' : undefined}
          >
            {site.id}
          </a>
          <span className="text-muted-foreground truncate font-mono text-xs">{hostOf(site)}</span>
        </span>
      </div>
      <SiteState site={site} facts={facts} />
    </li>
  );
}

function SiteList({ sites, facts }: { sites: SiteSummary[]; facts: FactsById }) {
  const current = readLastSite();
  return (
    <section
      className="bg-card mb-6 rounded-xl border"
      aria-label="Sites on this server"
      data-testid="installation-sites"
    >
      <div className={headRowClass} aria-hidden="true">
        <span>Site</span>
        <span>Live</span>
        <span>Waiting</span>
        <span>Live changed</span>
      </div>
      <ul>
        {sites.map((s) => (
          <SiteRow key={s.id} site={s} facts={facts[s.id]} current={s.id === current} />
        ))}
      </ul>
    </section>
  );
}

function SharedFacts() {
  const { project } = useApp();
  const domains = project.addresses ?? null;
  const { livePort, previewPort } = project.listeners;
  const ports = `${livePort ?? 'default'} (live) · ${previewPort ?? 'default'} (preview)`;
  return (
    <dl className={reviewListClass}>
      <div>
        <dt>Live hosts</dt>
        <dd>{domains ? <code>{`<site>.${domains.liveDomain}`}</code> : 'Set per site'}</dd>
      </div>
      <div>
        <dt>Preview hosts</dt>
        <dd>{domains ? <code>{`<site>.${domains.previewDomain}`}</code> : 'Set per site'}</dd>
      </div>
      <div>
        <dt>Ports</dt>
        <dd>{ports}</dd>
      </div>
      <div>
        <dt>Cache</dt>
        <dd>
          <code>{project.cacheUrl}</code>
        </dd>
      </div>
    </dl>
  );
}

function ConfigDetails() {
  const { project } = useApp();
  return (
    <details className="[&>summary]:w-fit [&>summary]:cursor-pointer" data-testid="installation-details">
      <summary className="text-muted-foreground min-h-6 text-sm font-medium">Details</summary>
      <dl className={cn(reviewListClass, 'mt-2')}>
        <div>
          <dt>Configuration</dt>
          <dd className="font-mono text-xs break-all" data-testid="config-file">
            {project.configFile}
          </dd>
        </div>
        <div>
          <dt>Revision</dt>
          <dd className="font-mono text-xs" title={project.revision ?? undefined} data-testid="config-revision">
            {project.exists ? shortRevision(project.revision) : 'file not created yet'}
          </dd>
        </div>
      </dl>
    </details>
  );
}

/** The shared editor stays open across the remount that follows its own save (a new revision). */
let editorOpen = false;

function SharedSettings() {
  const [editing, setEditingState] = useState(editorOpen);
  const setEditing = (open: boolean) => {
    editorOpen = open;
    setEditingState(open);
  };
  return (
    <section className="bg-card grid gap-4 rounded-xl border p-5" aria-labelledby="shared-title">
      <h2 id="shared-title">Shared by all sites</h2>
      <SharedFacts />
      <ConfigDetails />
      <div className="border-t pt-4">
        <Button
          type="button"
          variant="outline"
          aria-expanded={editing}
          aria-controls="shared-editor"
          onClick={() => setEditing(!editing)}
        >
          {editing ? 'Close shared settings' : 'Edit shared settings'}
        </Button>
      </div>
      {editing ? (
        <div id="shared-editor" className="grid gap-6">
          <HostingDomainsForm />
          <SharedSettingsForm />
        </div>
      ) : null}
    </section>
  );
}

function AddSite() {
  const { navigate } = useApp();
  return (
    <Button type="button" onClick={() => navigate(setupHash())}>
      <ICON.add aria-hidden="true" />
      Add site
    </Button>
  );
}

export function InstallationSites() {
  const { project, api } = useApp();
  const facts = useSiteFacts(
    api,
    project.sites.filter((s) => !s.problem).map((s) => s.id),
  );
  return (
    <>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <h1 className="text-2xl leading-tight md:text-3xl">Sites</h1>
        <div className="max-md:hidden">
          <AddSite />
        </div>
      </div>
      <SiteList sites={project.sites} facts={facts} />
      <SharedSettings />
      <PhoneActionBar>
        <AddSite />
      </PhoneActionBar>
    </>
  );
}
