// The state of History: the publications page by page, the named versions, the selected version and
// what the screen shows around them.
import { useCallback, useEffect, useMemo, useState } from 'react';

import { ApiError } from '../../api/client';
import type {
  HistoryAt,
  HistoryAvailability,
  HistoryEntry,
  HistoryPage,
  NamedVersion,
  SiteView,
} from '../../api/types';
import { useApp } from '../../app-context';
import { siteHash } from '../../routes';
import { useSiteRefs } from '../path/use-site-refs';
import { NAME_MAX } from './format';
import { withEmptyMarked } from './version-text';

export type Names =
  | { state: 'loading' }
  | { state: 'done'; versions: NamedVersion[]; next: string | null; total: number; maxNameLength: number }
  | { state: 'failed'; message: string };
export type View = 'named' | 'all';
/** An entry fetched for a named version that is not in the loaded publications. */
export type Fetched =
  { state: 'loading' } | { state: 'done'; entry: HistoryEntry } | { state: 'failed'; message: string; code: string };
export type Editing =
  | { kind: 'name'; release: string; liveFrom: string; current: NamedVersion | null }
  | { kind: 'remove'; version: NamedVersion };

/** The publications of the site, newest first, one page at a time. */
function useEntries(site: SiteView) {
  const { api } = useApp();
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (cursor: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const next = await api.history(site.id, cursor);
        setPage(next);
        setEntries((old) => (cursor ? [...old, ...next.entries] : next.entries));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [api, site.id],
  );
  /** Reads the newest versions again; the older ones that were read stay below them. */
  const refresh = useCallback(async () => {
    const newest = await api.history(site.id, null).catch(() => null);
    if (newest === null) return;
    const known = new Set(entries.map((entry) => entry.release));
    const isJoined = newest.entries.some((entry) => known.has(entry.release));
    const listed = new Set(newest.entries.map((entry) => entry.release));
    const older = isJoined ? entries.filter((entry) => !listed.has(entry.release)) : [];
    setEntries([...newest.entries, ...older]);
    setPage((old) => (old && older.length > 0 ? { ...newest, next: old.next } : newest));
  }, [api, site.id, entries]);
  return { page, entries, setEntries, error, setError, loading, load, refresh };
}

/** The named versions of the site. */
function useNames(site: SiteView) {
  const { api } = useApp();
  const [names, setNames] = useState<Names>({ state: 'loading' });

  /** Reads the named-versions index (one small object; never a scan of the history). */
  const loadNames = useCallback(
    async (cursor: string | null = null): Promise<NamedVersion[] | null> => {
      try {
        const result = await api.historyNames(site.id, cursor);
        let all: NamedVersion[] = result.versions;
        setNames((old) => {
          all = cursor && old.state === 'done' ? [...old.versions, ...result.versions] : result.versions;
          return {
            state: 'done',
            versions: all,
            next: result.next,
            total: result.total,
            maxNameLength: result.maxNameLength || NAME_MAX,
          };
        });
        return all;
      } catch (e) {
        // An older admin server without named versions answers "No such API route" (NOT_FOUND).
        const message =
          e instanceof ApiError && e.code === 'NOT_FOUND'
            ? 'This admin server does not support named versions.'
            : e instanceof Error
              ? e.message
              : String(e);
        setNames({ state: 'failed', message });
        return null;
      }
    },
    [api, site.id],
  );
  return { names, setNames, loadNames };
}

/** The selected version (from the route, else the first listed) and the entries read for named versions. */
function useSelected(
  site: SiteView,
  routeRelease: string | null,
  entries: HistoryEntry[],
  names: Names,
  loading: boolean,
  chosenView: View | null,
) {
  const { api, navigate } = useApp();
  const [fetched, setFetched] = useState<Record<string, Fetched>>({});

  const namedVersions = names.state === 'done' ? names.versions : [];
  const nameOf = new Map(namedVersions.map((v) => [v.release, v]));
  // Prefer the named view when any names exist (until the user picks a view).
  const view: View = chosenView ?? (names.state === 'done' && namedVersions.length > 0 ? 'named' : 'all');
  const listed: string[] = view === 'named' ? namedVersions.map((v) => v.release) : entries.map((e) => e.release);
  const selectedId = routeRelease ?? listed[0] ?? null;
  const selectedEntry = selectedId
    ? (entries.find((e) => e.release === selectedId) ??
      (fetched[selectedId]?.state === 'done' ? (fetched[selectedId] as { entry: HistoryEntry }).entry : null))
    : null;
  const selectedName = selectedId ? nameOf.get(selectedId) : undefined;
  const select = (release: string) => navigate(siteHash(site.id, 'history', release), { replace: true });

  // A named version older than the loaded publications: read its own entry (one bounded lookup).
  useEffect(() => {
    if (!selectedId || !nameOf.has(selectedId) || entries.some((e) => e.release === selectedId) || fetched[selectedId])
      return;
    if (loading) return;
    setFetched((f) => ({ ...f, [selectedId]: { state: 'loading' } }));
    api.historyEntry(site.id, selectedId).then(
      ({ entry }) => setFetched((f) => ({ ...f, [selectedId]: { state: 'done', entry } })),
      (e: unknown) =>
        setFetched((f) => ({
          ...f,
          [selectedId]: {
            state: 'failed',
            message: e instanceof Error ? e.message : String(e),
            code: e instanceof ApiError ? e.code : 'ERROR',
          },
        })),
    );
    // nameOf is derived from names; fetched guards against repeats.
  }, [api, site.id, selectedId, names, entries, fetched, loading]);
  return { fetched, setFetched, namedVersions, nameOf, view, selectedId, selectedEntry, selectedName, select };
}

/** Everything History shows; a new site starts over (the views, checks, names and notices). */
export function useVersions(site: SiteView, routeRelease: string | null) {
  const { page, entries: read, setEntries, error, setError, loading, load, refresh } = useEntries(site);
  const entries = useMemo(() => withEmptyMarked(read), [read]);
  useSiteRefs(site.id, !site.problem, refresh);
  const { names, setNames, loadNames } = useNames(site);
  const [checks, setChecks] = useState<Record<string, HistoryAvailability | 'checking' | { error: string }>>({});
  const [when, setWhen] = useState('');
  const [at, setAt] = useState<HistoryAt | null>(null);
  const [opening, setOpening] = useState(false);
  const [chosenView, setChosenView] = useState<View | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const selected = useSelected(site, routeRelease, entries, names, loading, chosenView);
  const { setFetched } = selected;

  useEffect(() => {
    setEntries([]);
    setChecks({});
    setAt(null);
    setFetched({});
    setNotice(null);
    setChosenView(null);
    setNames({ state: 'loading' });
    void load(null);
    void loadNames(null);
  }, [load, loadNames]);

  return {
    ...selected,
    page,
    entries,
    error,
    setError,
    loading,
    load,
    refresh,
    names,
    loadNames,
    checks,
    setChecks,
    when,
    setWhen,
    at,
    setAt,
    opening,
    setOpening,
    setChosenView,
    editing,
    setEditing,
    notice,
    setNotice,
  };
}
