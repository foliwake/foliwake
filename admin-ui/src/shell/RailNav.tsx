// The rail's destinations: the seven screens of a site, and the installation group (Sites, Members) closed at
// its foot. Every destination is one link and one tab stop; the current one carries aria-current="page".
import { Code, FileText, History, Layers, SlidersHorizontal, type LucideIcon } from 'lucide-react';

import { INSTALLATION_SITES_HASH, SECTIONS, orgHash, siteHash, type Route, type Section } from '../routes';
import { railLink, railLinkOff } from './shell-classes';

import { ICON } from '@/components/icons';
import { cn } from '@/lib/utils';

const SECTION_ICONS: Record<Section, LucideIcon> = {
  pages: FileText,
  redirects: ICON.redirects,
  media: ICON.media,
  sources: Layers,
  code: Code,
  history: History,
  settings: SlidersHorizontal,
};

const SECTION_KEYS = Object.keys(SECTIONS) as Section[];

/** The site's screens. Without a site to open them for they are shown, not linked. */
export function SiteNav({ siteId, current }: { siteId: string | null; current: Section | null }) {
  return (
    <nav aria-label="Site sections">
      <ul className="grid gap-0.5">
        {SECTION_KEYS.map((key) => {
          const Icon = SECTION_ICONS[key];
          const content = (
            <>
              <Icon aria-hidden="true" />
              {SECTIONS[key]}
            </>
          );
          return (
            <li key={key}>
              {siteId ? (
                <a
                  href={siteHash(siteId, key)}
                  className={railLink}
                  aria-current={current === key ? 'page' : undefined}
                >
                  {content}
                </a>
              ) : (
                <span className={railLinkOff} aria-disabled="true">
                  {content}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

const installLink = cn(railLink, 'min-h-8 pl-7 text-[0.8125rem]');

/** The installation level, closed unless one of its pages is open. Without installation authority: Members. */
export function InstallationGroup({ route, sites = true }: { route: Route; sites?: boolean }) {
  const here = route.kind === 'installation-sites' || route.kind === 'org';
  return (
    <details className="text-muted-foreground mt-auto" open={here || undefined} data-testid="installation-group">
      <summary
        className={cn(
          'flex min-h-9 cursor-pointer items-center rounded-md px-2.5 text-xs font-semibold',
          'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px] max-md:min-h-11',
        )}
      >
        Installation
      </summary>
      <nav aria-label="Installation">
        <ul className="grid gap-0.5">
          {sites ? (
            <li>
              <a
                href={INSTALLATION_SITES_HASH}
                className={installLink}
                aria-current={route.kind === 'installation-sites' ? 'page' : undefined}
                data-testid="nav-sites"
              >
                Sites
              </a>
            </li>
          ) : null}
          <li>
            <a
              href={orgHash(route.kind === 'org' ? route.org : null)}
              className={installLink}
              aria-current={route.kind === 'org' ? 'page' : undefined}
              data-testid="nav-members"
            >
              Members
            </a>
          </li>
        </ul>
      </nav>
    </details>
  );
}
