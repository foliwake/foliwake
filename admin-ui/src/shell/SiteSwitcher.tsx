// The site in the topbar and its popover: the sites (links to the same screen of each), "Add site" and
// "All sites" (Installation › Sites). On installation pages it keeps naming the last site, never "No site"
// while a site exists (site-memory.ts).
import { Check, ChevronDown, Plus } from 'lucide-react';

import type { SiteSummary } from '../api/types';
import { useApp } from '../app-context';
import { INSTALLATION_SITES_HASH, setupHash, siteHash, type Section } from '../routes';
import { popoverHead, popoverItem, popoverPanel, siteTile, topbarTrigger } from './shell-classes';
import { usePopover } from './use-popover';

import { cn } from '@/lib/utils';

interface Shown {
  label: string;
  detail: string;
  warn: boolean;
}

function shownSite(siteId: string | null, summary: SiteSummary | undefined, setup: boolean): Shown {
  if (setup && !siteId) return { label: 'New site', detail: 'Setting up', warn: false };
  if (!siteId) return { label: 'No site', detail: 'Add one to start', warn: false };
  if (summary?.problem) return { label: siteId, detail: 'Needs attention', warn: true };
  return { label: siteId, detail: summary?.liveHosts?.[0] ?? 'Switch site', warn: false };
}

function SiteRow({
  site,
  current,
  href,
  onPick,
}: {
  site: SiteSummary;
  current: boolean;
  href: string;
  onPick: () => void;
}) {
  return (
    <li>
      <a
        className={popoverItem}
        data-site={site.id}
        href={href}
        aria-current={current ? 'true' : undefined}
        onClick={onPick}
      >
        {/* The initial is drawn, not text: the row's text (and accessible name) is the site alone. */}
        <span
          className={cn(siteTile, 'size-7 before:content-[attr(data-initial)]')}
          data-initial={site.id.slice(0, 1).toUpperCase()}
          aria-hidden="true"
        />
        <span className="min-w-0 truncate">{site.id}</span>
        {site.problem ? <small className="text-warning"> (problem)</small> : null}
        {current ? <Check className="text-primary ml-auto size-4 shrink-0" aria-hidden="true" /> : null}
      </a>
    </li>
  );
}

export function SiteSwitcher({ siteId, section, setup }: { siteId: string | null; section: Section; setup: boolean }) {
  const { project, navigate } = useApp();
  const popover = usePopover();
  const summary = project.sites.find((s) => s.id === siteId);
  const shown = shownSite(siteId, summary, setup);
  const addSite = () => {
    popover.close(false);
    navigate(setupHash());
  };
  return (
    <div className="relative min-w-0" onKeyDown={popover.onKeyDown}>
      <button
        ref={popover.button}
        type="button"
        className={topbarTrigger}
        data-testid="site-switcher"
        aria-expanded={popover.open}
        aria-controls="site-menu"
        onClick={popover.toggle}
      >
        <span className={siteTile} aria-hidden="true">
          {setup && !siteId ? <Plus className="size-4" /> : shown.label.slice(0, 1).toUpperCase()}
        </span>
        <span className="grid min-w-0 leading-tight">
          <strong className="truncate text-[0.9375rem] font-semibold" data-testid="site-name">
            {shown.label}
          </strong>
          <small
            className={cn('truncate font-mono max-md:sr-only', shown.warn ? 'text-warning' : 'text-muted-foreground')}
          >
            {shown.detail}
          </small>
        </span>
        <ChevronDown className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </button>
      {popover.open ? (
        <div className={cn(popoverPanel, 'left-0')} id="site-menu" ref={popover.panel} role="group" aria-label="Sites">
          <p className={popoverHead}>Sites</p>
          <ul className="max-h-[min(20rem,50dvh)] overflow-y-auto">
            {siteId && !summary && !setup ? (
              <li className="text-muted-foreground px-2 py-1.5">{siteId} (unknown)</li>
            ) : null}
            {project.sites.map((s) => (
              <SiteRow
                key={s.id}
                site={s}
                current={!setup && s.id === siteId}
                href={siteHash(s.id, section)}
                onPick={() => popover.close(false)}
              />
            ))}
          </ul>
          <div className="mt-1 grid border-t pt-1">
            <button type="button" className={cn(popoverItem, 'text-primary')} onClick={addSite}>
              <Plus className="size-4 shrink-0" aria-hidden="true" />
              Add site
            </button>
            <a className={popoverItem} href={INSTALLATION_SITES_HASH} onClick={() => popover.close(false)}>
              All sites
            </a>
          </div>
        </div>
      ) : null}
    </div>
  );
}
