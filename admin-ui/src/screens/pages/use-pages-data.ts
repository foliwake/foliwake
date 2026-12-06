// What the list of Pages reads, a part at a time (docs/contracts/pages-api.md): the top of the tree with the
// branches that need attention, each folder when it is opened, the flat list 50 pages at a time, and the
// search on the server. Never the whole tree at once; Expand all is one pages.list of at most 500 pages.
// Every read names the preview it is about: when that preview (or live) moves on, everything is read again.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '../../api/client';
import type { CoreClient } from '../../api/core';
import type { PageAnswer, PagesFilter, PagesSearch } from '../../api/pages-types';
import { ROOT } from './select-rules';
import { type TreeData, emptyTree, knownFolders, listData, rootData, withFolder } from './tree-model';

/** Expand all reads the whole site in one request only up to this many pages. */
export const EXPAND_CAP = 500;
/** Above this many pages the tree is the default view. */
export const TREE_FROM = 60;
const SEARCH_DEBOUNCE_MS = 250;

export interface ListState {
  pages: PageAnswer[];
  total: number | null;
  cursor: string | null;
  loading: boolean;
  error: string | null;
}

export interface SearchState {
  query: string;
  answer: PagesSearch | null;
  loading: boolean;
  error: string | null;
}

const failure = (error: unknown) => (error instanceof Error ? error.message : 'the request failed');

/** The releases moved on since the read began: start again from the top. */
const stale = (error: unknown) =>
  error instanceof ApiError && (error.code === 'PREVIEW_CHANGED' || error.code === 'CURSOR_STALE');

const emptyList = (): ListState => ({ pages: [], total: null, cursor: null, loading: false, error: null });

interface Releases {
  site: string;
  preview: string | null;
  live: string | null;
}

/** `set` with `key` added or taken out. */
function toggled(set: ReadonlySet<string>, key: string, on: boolean): Set<string> {
  const next = new Set(set);
  if (on) next.add(key);
  else next.delete(key);
  return next;
}

/** The folders being read, and the ones whose read failed (with why). */
function useFolderMarks() {
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Map<string, string>>(new Map());
  const mark = useCallback((path: string, on: boolean) => setLoading((set) => toggled(set, path, on)), []);
  const setError = useCallback((path: string, message: string | null) => {
    setErrors((map) => {
      const next = new Map(map);
      if (message === null) next.delete(path);
      else next.set(path, message);
      return next;
    });
  }, []);
  const clear = useCallback(() => {
    setLoading(new Set());
    setErrors(new Map());
  }, []);
  return { loading, errors, mark, setError, clear };
}

type TreeSetters = {
  setData: (data: TreeData) => void;
  setOpen: (open: Set<string>) => void;
  setRootError: (error: string | null) => void;
};

/** Every folder open: the whole site in one pages.list (only up to EXPAND_CAP pages). */
function useExpandAll(
  core: CoreClient,
  releases: Releases,
  generation: { current: number },
  set: TreeSetters,
  onStale: () => void,
) {
  const [expanding, setExpanding] = useState(false);
  const { site, preview } = releases;
  const { setData, setOpen, setRootError } = set;
  const expandAll = useCallback(() => {
    const mine = generation.current;
    setExpanding(true);
    core.pagesList(site, { preview, limit: EXPAND_CAP }).then(
      (answer) => {
        if (mine !== generation.current) return;
        const all = listData(answer.pages);
        setData(all);
        setOpen(new Set(knownFolders(all)));
        setExpanding(false);
      },
      (error: unknown) => {
        if (mine !== generation.current) return;
        setExpanding(false);
        if (stale(error)) onStale();
        else setRootError(failure(error));
      },
    );
  }, [core, site, preview, generation, setData, setOpen, setRootError, onStale]);
  return { expanding, expandAll };
}

/** The tree: its top read once per releases, then a folder per request. */
function useTree(core: CoreClient, releases: Releases, onStale: () => void) {
  const [data, setData] = useState<TreeData>(emptyTree);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [rootError, setRootError] = useState<string | null>(null);
  const marks = useFolderMarks();
  const { mark, setError, clear } = marks;
  const { site, preview } = releases;
  const generation = useRef(0);
  const expand = useExpandAll(core, releases, generation, { setData, setOpen, setRootError }, onStale);

  const loadRoot = useCallback(() => {
    const mine = (generation.current += 1);
    setRootError(null);
    core.pagesTree(site, ROOT, preview).then(
      (answer) => {
        if (mine !== generation.current) return;
        const root = rootData(answer);
        setData(root.data);
        setOpen(root.open);
        clear();
      },
      (error: unknown) => {
        if (mine !== generation.current) return;
        if (stale(error)) onStale();
        else setRootError(failure(error));
      },
    );
  }, [core, site, preview, onStale, clear]);

  /** Reads a folder (or the next page of its pages, with `cursor`); a single-child chain reads on to its end. */
  const loadFolder = useCallback(
    function read(path: string, cursor?: string) {
      const mine = generation.current;
      mark(path, true);
      setError(path, null);
      core.pagesTree(site, path, preview, cursor).then(
        (answer) => {
          if (mine !== generation.current) return;
          setData((current) => withFolder(current, answer, Boolean(cursor)));
          mark(path, false);
          const only = answer.folders.length === 1 && answer.pages.length === 0 ? answer.folders[0] : undefined;
          if (only && !cursor) {
            setOpen((set) => toggled(set, only.path, true));
            read(only.path);
          }
        },
        (error: unknown) => {
          if (mine !== generation.current) return;
          mark(path, false);
          if (stale(error)) onStale();
          else setError(path, failure(error));
        },
      );
    },
    [core, site, preview, mark, setError, onStale],
  );

  const toggle = useCallback(
    (path: string, on: boolean) => {
      setOpen((set) => toggled(set, path, on));
      if (on && !data.entries.has(path)) loadFolder(path);
    },
    [data, loadFolder],
  );

  const collapseAll = useCallback(() => setOpen(new Set()), []);
  const { loading, errors } = marks;
  return { data, open, loading, errors, rootError, ...expand, loadRoot, loadFolder, toggle, collapseAll };
}

/** The flat list, 50 pages at a time, narrowed by a filter and a source. */
function useList(
  core: CoreClient,
  releases: Releases,
  query: { filter?: PagesFilter; source?: string },
  onStale: () => void,
) {
  const [list, setList] = useState<ListState>(emptyList);
  const { site, preview } = releases;
  const generation = useRef(0);
  const { filter, source } = query;

  const load = useCallback(
    (cursor?: string) => {
      const mine = cursor ? generation.current : (generation.current += 1);
      setList((current) => ({ ...(cursor ? current : emptyList()), loading: true, error: null }));
      const request = {
        preview,
        ...(filter ? { filter } : {}),
        ...(source ? { source } : {}),
        ...(cursor ? { cursor } : {}),
      };
      core.pagesList(site, request).then(
        (answer) => {
          if (mine !== generation.current) return;
          setList((current) => ({
            pages: cursor ? [...current.pages, ...answer.pages] : answer.pages,
            total: answer.total,
            cursor: answer.cursor,
            loading: false,
            error: null,
          }));
        },
        (error: unknown) => {
          if (mine !== generation.current) return;
          setList((current) => ({ ...current, loading: false, error: failure(error) }));
          if (stale(error)) onStale();
        },
      );
    },
    [core, site, preview, filter, source, onStale],
  );

  return { list, load, more: () => list.cursor && !list.loading && load(list.cursor) };
}

/** The search, debounced, on the server: the matches and the folders above them. */
function useSearch(core: CoreClient, releases: Releases, query: string, source: string, onStale: () => void) {
  const [search, setSearch] = useState<SearchState>({ query: '', answer: null, loading: false, error: null });
  const { site, preview } = releases;
  const q = query.trim();
  useEffect(() => {
    if (q === '') {
      setSearch({ query: '', answer: null, loading: false, error: null });
      return;
    }
    setSearch((current) => ({ ...current, query: q, loading: true, error: null }));
    let current = true;
    const timer = window.setTimeout(() => {
      core.pagesSearch(site, q, preview, source || undefined).then(
        (answer) => current && setSearch({ query: q, answer, loading: false, error: null }),
        (error: unknown) => {
          if (!current) return;
          setSearch({ query: q, answer: null, loading: false, error: failure(error) });
          if (stale(error)) onStale();
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [core, site, preview, q, source, onStale]);
  return search;
}

export interface PagesQuery {
  view: 'list' | 'tree';
  filter: 'all' | 'toPublish';
  query: string;
  source: string;
}

/** Everything the list of Pages reads for the releases it shows, and the reads it offers. */
export function usePagesData(core: CoreClient, releases: Releases, query: PagesQuery, onStale: () => void) {
  const tree = useTree(core, releases, onStale);
  const listQuery = useMemo(
    () => ({
      ...(query.filter === 'toPublish' ? { filter: 'toPublish' as const } : {}),
      ...(query.source ? { source: query.source } : {}),
    }),
    [query.filter, query.source],
  );
  const list = useList(core, releases, listQuery, onStale);
  const search = useSearch(core, releases, query.query, query.source, onStale);
  const key = `${releases.site}|${releases.preview}|${releases.live}`;
  const { loadRoot } = tree;
  const { load: loadList } = list;
  const ready = releases.preview !== null;
  useEffect(() => {
    if (ready) loadRoot();
  }, [key, ready, loadRoot]);
  const wantsList = query.view === 'list' || Boolean(query.source) || query.filter === 'toPublish';
  useEffect(() => {
    if (ready && wantsList) loadList();
  }, [key, ready, wantsList, loadList]);
  return { tree, list, search };
}

export type PagesData = ReturnType<typeof usePagesData>;
