// The installation's workspace in its frame: the rail (brand, the site's screens, unfinished setups, the
// installation group) and the topbar (site switcher, running work, account) around the open screen.
import { useMemo, type ReactNode, type RefObject } from 'react';

import { useApp } from '../app-context';
import type { EngineNotice } from '../api/types';
import { EngineNewsLine, SecurityWarning } from '../engine-updates/EngineNotice';
import { useEngineUpdates } from '../engine-updates/use-engine-updates';
import { ACTIVITY_TAB, siteHash, type Route } from '../routes';
import { DraftLinks } from '../screens/setup/DraftLinks';
import { CoreClient } from '../api/core';
import { AccountMenu } from './AccountMenu';
import { AppShell, type ContentWidth } from './AppShell';
import { Lockup } from './Brand';
import { InstallationGroup, SiteNav } from './RailNav';
import { RunningStrip } from './RunningStrip';
import { SiteSwitcher } from './SiteSwitcher';

export interface Account {
  email: string;
  role: string;
  onSignOut: () => void;
}

function widthOf(route: Route): ContentWidth {
  if (route.kind !== 'site') return 'regular';
  if (route.graph) return 'graph';
  if (route.section === 'pages' || route.section === 'media') return 'pages';
  return route.section === 'history' && route.sub !== ACTIVITY_TAB ? 'history' : 'regular';
}

function Rail({ route, siteId, notice }: { route: Route; siteId: string | null; notice: EngineNotice | null }) {
  const { project } = useApp();
  const setup = route.kind === 'setup';
  const draft = setup ? route.draftId : null;
  return (
    <>
      <a
        className="focus-visible:ring-ring/50 w-fit rounded-md px-2 py-1 outline-none focus-visible:ring-[3px]"
        href={siteId ? siteHash(siteId) : '#/'}
        aria-label="Foliwake: Pages of the selected site"
      >
        <Lockup />
      </a>
      <SiteNav siteId={setup ? null : siteId} current={route.kind === 'site' ? route.section : null} />
      {/* Unfinished setups resume their setup page, never a publishing dashboard. */}
      <DraftLinks
        current={draft}
        refreshKey={`${setup ? (draft ?? 'new') : ''}:${siteId ?? ''}:${project.revision ?? ''}`}
      />
      <InstallationGroup route={route} />
      <EngineNewsLine notice={notice} />
    </>
  );
}

/**
 * `siteId` is the site the frame names: the selected one, or on installation pages the remembered one
 * (null only without sites).
 */
export function Workspace({
  route,
  siteId,
  account,
  mainRef,
  children,
}: {
  route: Route;
  siteId: string | null;
  account: Account;
  mainRef: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const section = route.kind === 'site' ? route.section : 'pages';
  const { api } = useApp();
  const core = useMemo(() => new CoreClient(api), [api]);
  const updates = useEngineUpdates(api);
  const notice = updates.view?.notice ?? null;
  return (
    <AppShell
      rail={<Rail route={route} siteId={siteId} notice={notice} />}
      topbar={
        <>
          <SiteSwitcher siteId={siteId} section={section} setup={route.kind === 'setup'} />
          <div className="min-w-0">
            <RunningStrip siteId={route.kind === 'site' ? route.siteId : null} />
          </div>
          <AccountMenu {...account} core={core} api={api} updates={updates} />
        </>
      }
      width={widthOf(route)}
      mainRef={mainRef}
    >
      <SecurityWarning notice={notice} />
      {children}
    </AppShell>
  );
}
