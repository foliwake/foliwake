// The workspace frame: a sidebar (brand, site switcher, the site's destinations, the installation group)
// and a header (breadcrumbs, running operations, theme, account). On narrow screens the sidebar becomes
// a block above the header with the destinations in one scrollable row: every link stays visible and in
// one place in the DOM (keyboard order and the browser tests rely on it).
import { Activity, Building2, FileText, GitBranch, History, LayoutDashboard, Laptop, LogOut, Settings, Users, type LucideIcon } from 'lucide-react';
import { Fragment, type ReactNode, type RefObject } from 'react';

import { ACCOUNT_HASH, INSTALLATION_SITES_HASH, SECTIONS, orgHash, siteHash, type Route, type Section } from '../routes';

import { ICON } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { ThemeToggle } from './ThemeToggle';

const SECTION_ICONS: Record<Section, LucideIcon> = {
  overview: LayoutDashboard,
  pages: FileText,
  sources: ICON.source,
  frontend: GitBranch,
  activity: Activity,
  history: History,
  settings: Settings,
};

const navItem =
  'flex shrink-0 items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 [&_svg]:size-4 [&_svg]:shrink-0';
// Hover tints the rail; the current page is a sheet of its own with a rule and leaf-green ink, so the two
// never look alike (#31). Hover leaves the current page as it is.
const navLink = cn(
  navItem,
  'text-sidebar-foreground/85 border border-transparent not-aria-[current=page]:hover:bg-sidebar-accent not-aria-[current=page]:hover:text-sidebar-foreground',
  'aria-[current=page]:bg-card aria-[current=page]:border-sidebar-border aria-[current=page]:text-primary aria-[current=page]:font-semibold',
);

/** The site destinations. Without a selected site they are shown, not linked. */
export function WorkspaceNav({ selectedId, section }: { selectedId: string | null; section: Section | null }) {
  return (
    <nav aria-label="Workspace" className="-mx-1 flex gap-0.5 overflow-x-auto px-1 pb-1 md:mx-0 md:flex-col md:overflow-visible md:px-0 md:pb-0">
      {(Object.keys(SECTIONS) as Section[]).map((key) => {
        const Icon = SECTION_ICONS[key];
        return selectedId ? (
          <a key={key} href={siteHash(selectedId, key)} className={navLink} aria-current={section === key ? 'page' : undefined}>
            <Icon aria-hidden="true" />
            {SECTIONS[key]}
          </a>
        ) : (
          <span key={key} className={cn(navItem, 'text-muted-foreground/60')} aria-disabled="true">
            <Icon aria-hidden="true" />
            {SECTIONS[key]}
          </span>
        );
      })}
    </nav>
  );
}

/** The installation level: its sites, the organisation's members and this account's computers. */
export function InstallationNav({ route, sites = true }: { route: Route; sites?: boolean }) {
  return (
    <nav aria-label="Installation" className="grid gap-0.5">
      <span className="text-muted-foreground px-2.5 pb-1 text-xs font-semibold tracking-wider uppercase max-md:hidden">Installation</span>
      <div className="-mx-1 flex gap-0.5 overflow-x-auto px-1 md:mx-0 md:flex-col md:overflow-visible md:px-0">
        {sites ? (
          <a href={INSTALLATION_SITES_HASH} className={navLink} aria-current={route.kind === 'installation-sites' ? 'page' : undefined} data-testid="nav-sites">
            <Building2 aria-hidden="true" />
            Sites
          </a>
        ) : null}
        <a href={orgHash(route.kind === 'org' ? route.org : null)} className={navLink} aria-current={route.kind === 'org' ? 'page' : undefined} data-testid="nav-members">
          <Users aria-hidden="true" />
          Members
        </a>
        <a href={ACCOUNT_HASH} className={navLink} aria-current={route.kind === 'account' ? 'page' : undefined} data-testid="nav-computers">
          <Laptop aria-hidden="true" />
          Signed-in computers
        </a>
      </div>
    </nav>
  );
}

export interface Crumb {
  label: string;
  href?: string;
}

export function AppShell({
  sidebar,
  crumbs,
  status,
  email,
  role,
  onSignOut,
  mainRef,
  children,
}: {
  sidebar: ReactNode;
  crumbs: Crumb[];
  /** Header line between the breadcrumbs and the account (running operations). */
  status?: ReactNode;
  email: string;
  role: string;
  onSignOut: () => void;
  mainRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  return (
    <div className="bg-background min-h-dvh md:grid md:grid-cols-[16rem_minmax(0,1fr)]">
      <aside
        className={cn(
          'bg-sidebar text-sidebar-foreground border-sidebar-border flex flex-col gap-4 border-b p-3',
          'md:sticky md:top-0 md:h-dvh md:gap-5 md:overflow-y-auto md:border-r md:border-b-0 md:p-4',
        )}
      >
        {sidebar}
      </aside>
      <div className="flex min-w-0 flex-col">
        <header
          className={cn(
            'bg-background/90 supports-[backdrop-filter]:bg-background/70 sticky top-0 z-30 flex min-h-14 flex-wrap items-center',
            'gap-x-3 gap-y-1 border-b px-4 py-2 backdrop-blur md:px-8',
          )}
        >
          <Breadcrumb className="min-w-0">
            <BreadcrumbList>
              {/* Separators are list items of their own, beside the crumbs (never an <li> inside an <li>). */}
              {crumbs.map((crumb, index) => (
                <Fragment key={`${index}-${crumb.label}`}>
                  {index > 0 ? <BreadcrumbSeparator /> : null}
                  <BreadcrumbItem>{index === crumbs.length - 1 ? <BreadcrumbPage>{crumb.label}</BreadcrumbPage> : <span>{crumb.label}</span>}</BreadcrumbItem>
                </Fragment>
              ))}
            </BreadcrumbList>
          </Breadcrumb>
          <div className="min-w-0">{status}</div>
          <div className="ml-auto flex items-center gap-1.5">
            <ThemeToggle />
            <div className="hidden min-w-0 items-center gap-2 pl-1 sm:flex" data-testid="session-account">
              <span className="bg-secondary text-secondary-foreground flex size-7 items-center justify-center rounded-full text-xs font-semibold uppercase" aria-hidden="true">
                {email.slice(0, 1) || '?'}
              </span>
              <span className="grid leading-tight">
                <span className="max-w-48 truncate text-xs font-medium" data-testid="session-email">
                  {email}
                </span>
                <Badge variant="neutral" className="px-1 py-0 text-xs" data-testid="session-role">
                  {role}
                </Badge>
              </span>
            </div>
            <Button type="button" variant="ghost" size="sm" onClick={onSignOut}>
              <LogOut aria-hidden="true" />
              Sign out
            </Button>
          </div>
        </header>
        <main id="main" ref={mainRef} tabIndex={-1} className="mx-auto w-full max-w-6xl min-w-0 flex-1 px-4 py-6 outline-none md:px-8 md:py-8">
          {children}
        </main>
      </div>
    </div>
  );
}
