// The dashboard: sign-in, data loading, hash routing and the workspace around the open screen (the five
// destinations of a site: Pages, Sources, Code, History, Settings; the installation pages).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { AdminApi, ApiError } from './api/client';
import { CoreClient } from './api/core';
import type {
  CdnProvidersView,
  PluginRegistryView,
  ProjectView,
  RawSiteConfig,
  SharedSettings,
  SiteStatus,
  SiteView,
} from './api/types';
import { AppContext, outcomeFromError, type AppState, type CheckRun, type SavedNotice } from './app-context';
import { roleLabel, useOrganizations } from './organizations';
import { writeSite } from './site-save';
import { parseRoute, siteHash, type Route } from './routes';
import { PeopleApp, PeopleScreen } from './people/PeopleArea';
import { SetupScreen } from './screens/setup/SetupScreen';
import { InstallationSites } from './screens/installation/InstallationSites';
import { EmptyProject } from './shell/EmptyProject';
import { CenterScreen, SignIn } from './shell/SignIn';
import { fallbackSite, readLastSite, rememberSite } from './shell/site-memory';
import { ProjectProblems, SiteUnavailable, Toast } from './shell/workspace-notices';
import { Workspace } from './shell/Workspace';
import { SiteScreen, screenLabel } from './site-screens';

import { Button } from '@/components/ui/button';

const NO_PLUGINS: PluginRegistryView = { plugins: [], planned: [] };

type Phase =
  | { kind: 'starting' }
  | { kind: 'signed-out'; error?: string }
  | { kind: 'loading' }
  | { kind: 'ready' }
  | { kind: 'people' }
  | { kind: 'failed'; message: string };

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
    const [pl, c] = await Promise.all([
      p.features?.sourceIntegration === false ? Promise.resolve(NO_PLUGINS) : api.plugins(),
      api.cdnProviders(),
    ]);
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
      else
        setPhase({
          kind: 'failed',
          message: error instanceof Error ? error.message : 'Could not load the configuration.',
        });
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

  const siteIds = useMemo(() => project?.sites.map((s) => s.id) ?? [], [project]);
  const selectedId = route.kind === 'site' ? route.siteId : null;
  // The site named where none is selected (installation pages, setup): the last one shown, else the first.
  const shownSite = selectedId ?? fallbackSite(siteIds, readLastSite());

  // Default route: the last site's (or the first site's) Pages; never a fallback for an unknown ID.
  useEffect(() => {
    if (phase.kind !== 'ready' || route.kind !== 'none' || !shownSite) return;
    window.history.replaceState(null, '', siteHash(shownSite));
    setRoute(readRoute(window.location.hash));
  }, [phase.kind, route.kind, shownSite]);

  useEffect(() => {
    if (selectedId && siteIds.includes(selectedId)) rememberSite(selectedId);
  }, [selectedId, siteIds]);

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
      setSiteError(
        error instanceof ApiError && error.code === 'SITE_UNKNOWN'
          ? `There is no site “${selectedId}” in this configuration.`
          : error instanceof Error
            ? error.message
            : 'Could not load this site.',
      );
    }
  }, [api, selectedId]);

  useEffect(() => {
    if (phase.kind !== 'ready') return;
    setSite((current) => (current?.id === selectedId ? current : null));
    void reloadSite();
  }, [phase.kind, reloadSite, revision, selectedId]);

  // Focus moves to the workspace when the destination changes (not when a drawer opens inside it).
  const label = screenLabel(route);
  useEffect(() => {
    mainRef.current?.focus({ preventScroll: true });
    const parts = [label, selectedId, 'Foliwake admin'].filter(Boolean);
    document.title = parts.join(' · ');
  }, [label, selectedId]);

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
        setStatus((s) => ({
          ...s,
          [siteId]: { error: error instanceof Error ? error.message : 'Status unavailable.' },
        }));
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
      setChecks((c) => ({
        ...c,
        [key]: { state: 'failed', code, message: error instanceof Error ? error.message : 'Check failed.' },
      }));
    }
  }, []);

  const saveSite = useCallback<AppState['saveSite']>(
    async (siteId, raw: RawSiteConfig, what, baseRevision, onWritten) => {
      if (!project) return { kind: 'error', message: 'Not loaded.' };
      try {
        // A form sends the revision its draft was started from: a stale draft gets 409 CONFIG_CONFLICT.
        const expected = baseRevision !== undefined ? baseRevision : project.revision;
        const written = await writeSite(api, { siteId, raw, expected, projectRevision: project.revision });
        if (written.kind !== 'saved') return written;
        // The notice appears only once the saved configuration is loaded: edits typed on the previous revision would
        // be dropped when it reloads (review P3-D). A save that changed nothing (same revision) says so.
        const { response } = written;
        const unchanged = siteId !== null && response.revision === expected;
        onWritten?.();
        try {
          await loadAll();
        } finally {
          setSaved((s) => ({ ...s, [raw.id]: { response, what, unchanged } }));
        }
        return written;
      } catch (error) {
        return outcomeFromError(error);
      }
    },
    [api, loadAll, project],
  );

  const saveShared = useCallback<AppState['saveShared']>(
    async (shared: SharedSettings) => {
      if (!project?.revision)
        return { kind: 'error', message: 'Shared settings can be saved after the first site exists.' };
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
  if (phase.kind === 'people')
    return <PeopleApp api={api} route={route} email={account.email} onSignOut={() => void signOut()} />;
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
    owner: account.installation,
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
      <Workspace
        route={route}
        siteId={shownSite}
        account={{
          email: account.email,
          role: roleLabel(organizations, account.installation, selectedId),
          onSignOut: () => void signOut(),
        }}
        mainRef={mainRef}
      >
        <ProjectProblems problems={project.problems} />
        {route.kind === 'setup' ? (
          <SetupScreen
            key={route.draftId ?? 'new'}
            draftId={route.draftId}
            onLeave={() => navigate(shownSite ? siteHash(shownSite) : '#/')}
          />
        ) : route.kind === 'org' || route.kind === 'account' ? (
          <PeopleScreen core={core} route={route} email={account.email} installation organizations={organizations} />
        ) : route.kind === 'installation-sites' ? (
          <InstallationSites />
        ) : project.sites.length === 0 ? (
          <EmptyProject />
        ) : route.kind !== 'site' ? null : siteError ? (
          <SiteUnavailable message={siteError} />
        ) : !state.site ? (
          <p className="text-muted-foreground" role="status">
            Loading {selectedId}…
          </p>
        ) : (
          <SiteScreen key={screenKey} route={route} site={state.site} />
        )}
      </Workspace>
      <Toast text={toastText} />
    </AppContext.Provider>
  );
}

/** Parses the hash; an older or incomplete hash is replaced in the address bar (no new history entry). */
function readRoute(hash: string): Route {
  const { route, canonical } = parseRoute(hash);
  if (canonical && hash) window.history.replaceState(null, '', canonical);
  return route;
}
