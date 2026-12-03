// Workspace shell: sign-in, data loading, hash routing, the site switcher and
// the five destinations (Pages, Sources, Frontend, History, Settings).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AdminApi, ApiError } from './api/client';
import { CoreClient } from './api/core';
import type { CdnProvidersView, PluginRegistryView, ProjectView, RawSiteConfig, SharedSettings, SiteStatus, SiteView } from './api/types';
import { AppContext, outcomeFromError, type AppState, type CheckRun, type SaveOutcome, type SavedNotice } from './app-context';
import { roleLabel, useOrganizations } from './organizations';
import { INSTALLATION_SITES_HASH, SECTIONS, SETTINGS_TABS, parseRoute, siteHash, type Route, type Section } from './routes';
import { PeopleApp, PeopleScreen } from './people/PeopleArea';
import { ActivityScreen } from './screens/Activity';
import { DraftLinks } from './screens/setup/DraftLinks';
import { SetupScreen } from './screens/setup/SetupScreen';
import { FrontendScreen } from './screens/Frontend';
import { HistoryScreen } from './screens/history/HistoryScreen';
import { InstallationSites } from './screens/InstallationSites';
import { OverviewScreen } from './screens/Overview';
import { PagesScreen } from './screens/pages/PagesScreen';
import { SettingsScreen } from './screens/Settings';
import { SourcesScreen } from './screens/sources';
import { AppShell, InstallationNav, WorkspaceNav, type Crumb } from './shell/AppShell';
import { Lockup } from './shell/Brand';
import { EmptyProject } from './shell/EmptyProject';
import { RunningStrip } from './shell/RunningStrip';
import { CenterScreen, SignIn } from './shell/SignIn';
import { SiteSwitcher } from './shell/SiteSwitcher';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

const NO_PLUGINS: PluginRegistryView = { plugins: [], planned: [] };

type Phase = { kind: 'starting' } | { kind: 'signed-out'; error?: string } | { kind: 'loading' } | { kind: 'ready' } | { kind: 'people' } | { kind: 'failed'; message: string };

export function App() {
  const api = useMemo(() => new AdminApi(), []);
  const [phase, setPhase] = useState<Phase>({ kind: 'starting' });
  const [account, setAccount] = useState({ email: '', installation: false });
  const core = useMemo(() => new CoreClient(api), [api]);
  // The account's memberships, for its role in the header and the people screens: read once signed in.
  const organizations = useOrganizations(core, phase.kind === 'ready');
  const [project, setProject] = useState<ProjectView | null>(null);
  const [plugins, setPlugins] = useState<PluginRegistryView | null>(null);
  const [cdn, setCdn] = useState<CdnProvidersView | null>(null);
  const [route, setRoute] = useState<Route>(() => readRoute(window.location.hash));
  const [site, setSite] = useState<SiteView | null>(null);
  // Configuration revision the loaded SiteView belongs to: screens render only for the current one.
  const [siteRevision, setSiteRevision] = useState<string | null | undefined>(undefined);
  const revisionRef = useRef<string | null>(null);
  const [siteError, setSiteError] = useState<string | null>(null);
  const [status, setStatus] = useState<AppState['status']>({});
  const [checks, setChecks] = useState<Record<string, CheckRun>>({});
  const [saved, setSaved] = useState<Record<string, SavedNotice | undefined>>({});
  const [toastText, setToastText] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const mainRef = useRef<HTMLElement>(null);

  const toast = useCallback((message: string) => {
    setToastText(message);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastText(null), 5500);
  }, []);

  const loadAll = useCallback(async () => {
    const p = await api.project();
    // A server without content-source integration has no plugin registry (501); don't ask it.
    const [pl, c] = await Promise.all([p.features?.sourceIntegration === false ? Promise.resolve(NO_PLUGINS) : api.plugins(), api.cdnProviders()]);
    setProject(p);
    setPlugins(pl);
    setCdn(c);
    return p;
  }, [api]);

  const enter = useCallback(async () => {
    setPhase({ kind: 'loading' });
    try {
      await loadAll();
      setPhase({ kind: 'ready' });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setPhase({ kind: 'signed-out' });
      else setPhase({ kind: 'failed', message: error instanceof Error ? error.message : 'Could not load the configuration.' });
    }
  }, [loadAll]);

  // Start: the account session the e-mail link left (an HttpOnly cookie), or the sign-in screen.
  useEffect(() => {
    api.onUnauthorized = () => setPhase({ kind: 'signed-out', error: 'Your session ended. Sign in again.' });
    void (async () => {
      try {
        const session = await api.session();
        if (!session.authenticated) {
          setPhase({ kind: 'signed-out', ...(session.error ? { error: session.error } : {}) });
          return;
        }
        setAccount({ email: session.email ?? '', installation: session.installation !== false });
        // Without installation authority: the organisation and account screens only.
        if (session.installation === false) return setPhase({ kind: 'people' });
      } catch {
        setPhase({ kind: 'failed', message: 'The admin server could not be reached.' });
        return;
      }
      await enter();
    })();
  }, [api, enter]);

  useEffect(() => {
    const onHash = () => setRoute(readRoute(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigate = useCallback((hash: string, options?: { replace?: boolean }) => {
    if (options?.replace) {
      window.history.replaceState(null, '', hash);
      setRoute(readRoute(hash));
    } else if (window.location.hash === hash) setRoute(readRoute(hash));
    else window.location.hash = hash;
  }, []);

  // Default route: the first site's Overview (never a fallback for an unknown ID).
  useEffect(() => {
    if (phase.kind !== 'ready' || !project) return;
    if (route.kind === 'none' && project.sites.length > 0) {
      window.history.replaceState(null, '', siteHash(project.sites[0]!.id, 'overview'));
      setRoute(readRoute(window.location.hash));
    }
  }, [phase.kind, project, route.kind]);

  const selectedId = route.kind === 'site' ? route.siteId : null;
  const section: Section | null = route.kind === 'site' ? route.section : null;
  const settingsTab = route.kind === 'site' && route.section === 'settings' ? route.sub : null;
  // The site the user came from, for leaving the setup page.
  const lastSite = useRef<string | null>(null);
  if (selectedId) lastSite.current = selectedId;
  const revision = project?.revision ?? null;
  revisionRef.current = revision;

  const reloadSite = useCallback(async () => {
    if (!selectedId) {
      setSite(null);
      setSiteError(null);
      return;
    }
    const forRevision = revisionRef.current;
    try {
      const view = await api.site(selectedId);
      setSite(view);
      setSiteRevision(forRevision);
      setSiteError(null);
    } catch (error) {
      setSite(null);
      setSiteError(error instanceof ApiError && error.code === 'SITE_UNKNOWN' ? `There is no site “${selectedId}” in this configuration.` : error instanceof Error ? error.message : 'Could not load this site.');
    }
  }, [api, selectedId]);

  useEffect(() => {
    if (phase.kind !== 'ready') return;
    setSite((current) => (current?.id === selectedId ? current : null));
    void reloadSite();
  }, [phase.kind, reloadSite, revision, selectedId]);

  // Focus moves to the workspace when the destination changes (not when a drawer opens inside it).
  useEffect(() => {
    mainRef.current?.focus({ preventScroll: true });
    const label = screenLabel(route, section, settingsTab);
    document.title = selectedId ? `${label} · ${selectedId} · Foliwake admin` : label ? `${label} · Foliwake admin` : 'Foliwake admin';
  }, [route.kind, section, settingsTab, selectedId]);

  const reloadAll = useCallback(async () => {
    try {
      await loadAll();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Reload failed.');
    }
  }, [loadAll, toast]);

  const loadStatus = useCallback(
    async (siteId: string) => {
      setStatus((s) => ({ ...s, [siteId]: { loading: true } }));
      try {
        const result: SiteStatus = await api.siteStatus(siteId);
        setStatus((s) => ({ ...s, [siteId]: result }));
      } catch (error) {
        setStatus((s) => ({ ...s, [siteId]: { error: error instanceof Error ? error.message : 'Status unavailable.' } }));
      }
    },
    [api],
  );

  const runCheck = useCallback<AppState['runCheck']>(async (key, run) => {
    setChecks((c) => ({ ...c, [key]: { state: 'running' } }));
    try {
      const result = await run();
      setChecks((c) => ({ ...c, [key]: { state: 'done', result } }));
    } catch (error) {
      const code = error instanceof ApiError ? error.code : 'ERROR';
      setChecks((c) => ({ ...c, [key]: { state: 'failed', code, message: error instanceof Error ? error.message : 'Check failed.' } }));
    }
  }, []);

  const saveSite = useCallback<AppState['saveSite']>(
    async (siteId, raw: RawSiteConfig, what, baseRevision, onWritten) => {
      if (!project) return { kind: 'error', message: 'Not loaded.' };
      try {
        const validation = await api.validate(siteId ? { siteId, site: raw } : { site: raw });
        if (!validation.valid) return { kind: 'invalid', fields: validation.fields, problems: validation.problems } satisfies SaveOutcome;
        // A form sends the revision its draft was started from: a stale draft gets 409 CONFIG_CONFLICT.
        const expected = baseRevision !== undefined ? baseRevision : project.revision;
        const response = siteId ? await api.updateSite(siteId, expected ?? '', raw) : await api.createSite(project.revision, raw);
        // The notice appears only once the saved configuration is loaded: until then the screen still
        // shows the previous revision, and edits typed there would be dropped when it reloads (review
        // P3-D). A save that changed nothing (same revision) says so instead of "saved".
        const unchanged = siteId !== null && response.revision === expected;
        onWritten?.();
        try {
          await loadAll();
        } finally {
          setSaved((s) => ({ ...s, [raw.id]: { response, what, unchanged } }));
        }
        return { kind: 'saved', response };
      } catch (error) {
        return outcomeFromError(error);
      }
    },
    [api, loadAll, project],
  );

  const saveShared = useCallback<AppState['saveShared']>(
    async (shared: SharedSettings) => {
      if (!project?.revision) return { kind: 'error', message: 'Shared settings can be saved after the first site exists.' };
      try {
        const validation = await api.validate({ shared });
        if (!validation.valid) return { kind: 'invalid', fields: validation.fields, problems: validation.problems };
        const response = await api.updateShared(project.revision, shared);
        const unchanged = response.revision === project.revision;
        try {
          await loadAll();
        } finally {
          setSaved((s) => ({ ...s, '*shared': { response, what: 'Shared settings', unchanged } }));
        }
        return { kind: 'saved', response };
      } catch (error) {
        return outcomeFromError(error);
      }
    },
    [api, loadAll, project],
  );

  const dismissSaved = useCallback((key: string) => setSaved((s) => ({ ...s, [key]: undefined })), []);

  const signOut = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      setProject(null);
      setSite(null);
      setChecks({});
      setPhase({ kind: 'signed-out' });
    }
  }, [api]);

  if (phase.kind === 'starting' || phase.kind === 'loading') {
    return (
      <CenterScreen role="status">
        <p className="text-muted-foreground">Loading configuration…</p>
      </CenterScreen>
    );
  }
  if (phase.kind === 'signed-out') return <SignIn error={phase.error} />;
  if (phase.kind === 'people') return <PeopleApp api={api} route={route} email={account.email} onSignOut={() => void signOut()} />;
  if (phase.kind === 'failed' || !project || !plugins || !cdn) {
    return (
      <CenterScreen role="alert">
        <p>{phase.kind === 'failed' ? phase.message : 'Not loaded.'}</p>
        <Button type="button" variant="outline" onClick={() => void enter()}>
          Try again
        </Button>
      </CenterScreen>
    );
  }

  const state: AppState = {
    api,
    project,
    plugins,
    sourcesAvailable: project.features?.sourceIntegration !== false,
    sourcesReason: project.features?.reason ?? '',
    cdn,
    reloadAll,
    site: site && site.id === selectedId && siteRevision === project.revision ? site : null,
    siteError,
    reloadSite,
    status,
    loadStatus,
    checks,
    runCheck,
    saved,
    dismissSaved,
    saveSite,
    saveShared,
    toast,
    navigate,
  };

  const screenKey = `${selectedId ?? ''}:${project.revision ?? 'new'}`;

  return (
    <AppContext.Provider value={state}>
      <a
        className="bg-card fixed -top-24 left-4 z-50 rounded-md border px-3 py-2 shadow focus:top-3"
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          mainRef.current?.focus();
        }}
      >
        Skip to content
      </a>
      <AppShell
        sidebar={
          <>
            <a
              className="w-fit rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              href={selectedId ? siteHash(selectedId, 'overview') : '#/'}
              aria-label="Foliwake: overview of the selected site"
            >
              <Lockup />
            </a>
            <SiteSwitcher selectedId={selectedId} section={section} setup={route.kind === 'setup'} />
            {/* Unfinished setups resume their setup page, never a publishing dashboard. */}
            <DraftLinks
              current={route.kind === 'setup' ? route.draftId : null}
              refreshKey={`${route.kind === 'setup' ? (route.draftId ?? 'new') : ''}:${selectedId ?? ''}:${project.revision ?? ''}`}
            />
            <WorkspaceNav selectedId={selectedId} section={section} />
            <div className="md:mt-auto">
              <InstallationNav route={route} />
            </div>
            <p className="text-muted-foreground hidden items-center gap-2 text-xs md:flex">
              <span className="bg-brand-vein size-1.5 rounded-full" aria-hidden="true" />
              Local admin · this computer only
            </p>
          </>
        }
        crumbs={crumbsFor(route, selectedId, section, settingsTab)}
        status={<RunningStrip siteId={selectedId} />}
        email={account.email}
        role={roleLabel(organizations, account.installation, selectedId)}
        onSignOut={() => void signOut()}
        mainRef={mainRef}
      >
        {project.problems && project.problems.length > 0 ? (
          <Alert variant="destructive" className="mb-6" role="alert" data-testid="project-problems">
            <AlertTitle>
              <h2>The configuration file has problems</h2>
            </AlertTitle>
            <AlertDescription>
              <ul className="list-disc pl-5">
                {project.problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
              <p className="text-muted-foreground">The CLI refuses this file until they are fixed. Saving through the dashboard is refused while they remain.</p>
            </AlertDescription>
          </Alert>
        ) : null}
        {route.kind === 'setup' ? (
          <SetupScreen
            key={route.draftId ?? 'new'}
            draftId={route.draftId}
            onLeave={() => navigate(lastSite.current && project.sites.some((x) => x.id === lastSite.current) ? siteHash(lastSite.current) : project.sites[0] ? siteHash(project.sites[0].id) : '#/')}
          />
        ) : route.kind === 'org' || route.kind === 'account' ? (
          <PeopleScreen core={core} route={route} email={account.email} installation organizations={organizations} />
        ) : route.kind === 'installation-sites' ? (
          <InstallationSites />
        ) : project.sites.length === 0 ? (
          <EmptyProject />
        ) : route.kind !== 'site' ? null : siteError ? (
          <Alert variant="destructive" role="alert">
            <AlertTitle>
              <h1 className="text-lg">Site not available</h1>
            </AlertTitle>
            <AlertDescription>
              <p>{siteError}</p>
              <p className="text-muted-foreground">
                Choose another site in the site switcher, or see <a className="text-primary underline-offset-4 hover:underline" href={INSTALLATION_SITES_HASH}>all sites</a>. Other sites are unaffected.
              </p>
            </AlertDescription>
          </Alert>
        ) : !state.site ? (
          <p className="text-muted-foreground" role="status">
            Loading {selectedId}…
          </p>
        ) : (
          <Screen key={screenKey} route={route} site={state.site} />
        )}
      </AppShell>
      <div
        role="status"
        aria-live="polite"
        className={toastText ? 'bg-foreground text-background fixed right-4 bottom-4 z-50 max-w-sm rounded-lg px-4 py-3 text-sm shadow-lg' : 'sr-only'}
      >
        {toastText}
      </div>
    </AppContext.Provider>
  );
}

/** The name of the open screen, for the document title ('' when there is none). */
function screenLabel(route: Route, section: Section | null, settingsTab: string | null): string {
  if (route.kind === 'setup') return 'Add site';
  if (route.kind === 'installation-sites') return 'Sites';
  if (!section) return '';
  if (settingsTab && settingsTab in SETTINGS_TABS) return SETTINGS_TABS[settingsTab as keyof typeof SETTINGS_TABS];
  return SECTIONS[section];
}

function crumbsFor(route: Route, selectedId: string | null, section: Section | null, settingsTab: string | null): Crumb[] {
  if (route.kind === 'setup') return [{ label: 'Add site' }];
  if (route.kind === 'org') return [{ label: 'Installation' }, { label: 'Members' }];
  if (route.kind === 'account') return [{ label: 'Installation' }, { label: 'Signed-in computers' }];
  if (route.kind === 'installation-sites') return [{ label: 'Installation' }, { label: 'Sites' }];
  const crumbs: Crumb[] = [{ label: selectedId ?? '—' }];
  if (section) crumbs.push({ label: SECTIONS[section] });
  if (settingsTab && settingsTab in SETTINGS_TABS) crumbs.push({ label: SETTINGS_TABS[settingsTab as keyof typeof SETTINGS_TABS] });
  return crumbs;
}

/** Parses the hash; an older or incomplete hash is replaced in the address bar (no new history entry). */
function readRoute(hash: string): Route {
  const { route, canonical } = parseRoute(hash);
  if (canonical && hash) window.history.replaceState(null, '', canonical);
  return route;
}

function Screen({ route, site }: { route: Extract<Route, { kind: 'site' }>; site: SiteView }) {
  switch (route.section) {
    case 'overview':
      return <OverviewScreen site={site} />;
    case 'activity':
      return <ActivityScreen site={site} />;
    case 'pages':
      return <PagesScreen site={site} pageId={route.sub} />;
    case 'sources':
      return <SourcesScreen site={site} focus={route.sub} />;
    case 'frontend':
      return <FrontendScreen site={site} />;
    case 'history':
      return <HistoryScreen site={site} release={route.sub} />;
    case 'settings':
      return <SettingsScreen site={site} tab={route.sub} />;
  }
}
