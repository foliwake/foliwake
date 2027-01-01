// What the list of Pages reads, a part at a time (docs/contracts/pages-api.md): the top of the tree with the
// branches that need attention, each folder when it is opened, the flat list 50 pages at a time, and the
// search on the server. Never the whole tree at once; Expand all is one pages.list of at most 500 pages.
// Every read names the preview it is about: when that preview (or live) moves on, everything is read again. What was
// read is kept with the site and the preview it is of, and given only for those: rows of another preview are never on
// screen, however long the new ones take. What the person opened is kept over it: the same folders are open again, and
// the list is as long as it was.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError } from '../../api/client';
import type { CoreClient } from '../../api/core';
import type { PageAnswer, PagesFilter, PagesSearch } from '../../api/pages-types';
import { type OpenedFolders, allFolders, openedAgain, untouched, withToggled } from './opened-folders';
import { ROOT } from './select-rules';
import { type TreeData, emptyTree, knownFolders, listData, rootData, withFolder } from './tree-model';

/** Expand all reads the whole site in one request only up to this many pages. */
export const EXPAND_CAP = 500;
/** Above this many pages the tree is the default view. */
export const TREE_FROM = 60;
/** The list is read in parts of this many pages (the API's own default). */
const PART = 50;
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

/** What was read, with the site and the preview it is of. */
interface Of<T> {
  of: string;
  value: T;
}

/** The site and the preview of a read. Live is not in it: another live version changes no page of the preview. */
const readOf = ({ site, preview }: Releases): string => `${site}|${preview}`;

/** State that belongs to one preview: of any other it is `empty`, and what still sets it for another is dropped. */
function useStateOf<T>(of: string, empty: () => T) {
  const [kept, setKept] = useState<Of<T>>(() => ({ of, value: empty() }));
  const blank = useMemo(empty, [of]);
  const onScreen = useRef(of);
  onScreen.current = of;
  const set = useCallback(
    (next: T | ((current: T) => T)) => {
      if (onScreen.current !== of) return;
      setKept((before) => {
        const current = before.of === of ? before.value : empty();
        return { of, value: typeof next === 'function' ? (next as (current: T) => T)(current) : next };
      });
    },
    [of],
  );
  return [kept.of === of ? kept.value : blank, set] as const;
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

type FolderSetters = {
  setData: (next: (data: TreeData) => TreeData) => void;
  setOpen: (next: (open: Set<string>) => Set<string>) => void;
};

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
  opened: { current: OpenedFolders },
  set: TreeSetters,
  onStale: () => void,
) {
  const [expanding, setExpanding] = useStateOf<boolean>(readOf(releases), () => false);
  const { site, preview } = releases;
  const { setData, setOpen, setRootError } = set;
  const expandAll = useCallback(() => {
    const mine = generation.current;
    setExpanding(true);
    core.pagesList(site, { preview, limit: EXPAND_CAP }).then(
      (answer) => {
        setExpanding(false);
        if (mine !== generation.current) return;
        const all = listData(answer.pages);
        setData(all);
        setOpen(openedAgain(opened.current, new Set(knownFolders(all))));
      },
      (error: unknown) => {
        setExpanding(false);
        if (mine !== generation.current) return;
        if (stale(error)) onStale();
        else setRootError(failure(error));
      },
    );
  }, [core, site, preview, generation, opened, setData, setOpen, setRootError, setExpanding, onStale]);
  return { expanding, expandAll };
}

/** Reads a folder (or the next page of its pages, with `cursor`); a single-child chain reads on to its end. */
function useFolderReads(
  core: CoreClient,
  { site, preview }: Releases,
  generation: { current: number },
  { setData, setOpen }: FolderSetters,
  { mark, setError }: Pick<ReturnType<typeof useFolderMarks>, 'mark' | 'setError'>,
  onStale: () => void,
) {
  return useCallback(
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
    [core, site, preview, generation, mark, setError, onStale, setData, setOpen],
  );
}

/** The tree: its top read once per releases, then a folder per request. */
function useTree(core: CoreClient, releases: Releases, onStale: () => void) {
  const of = readOf(releases);
  const [data, setData] = useStateOf<TreeData>(of, emptyTree);
  const [open, setOpen] = useStateOf<Set<string>>(of, () => new Set());
  const [rootError, setRootError] = useStateOf<string | null>(of, () => null);
  const marks = useFolderMarks();
  const { clear } = marks;
  const { site, preview } = releases;
  const generation = useRef(0);
  const opened = useRef(untouched);
  const { expanding, expandAll } = useExpandAll(
    core,
    releases,
    generation,
    opened,
    { setData, setOpen, setRootError },
    onStale,
  );

  const loadFolder = useFolderReads(core, releases, generation, { setData, setOpen }, marks, onStale);

  const loadRoot = useCallback(() => {
    const mine = (generation.current += 1);
    setRootError(null);
    core.pagesTree(site, ROOT, preview).then(
      (answer) => {
        if (mine !== generation.current) return;
        const root = rootData(answer);
        const open = openedAgain(opened.current, root.open);
        setData(root.data);
        setOpen(open);
        clear();
        const count = root.data.summaries.get(ROOT)?.pages ?? 0;
        if (opened.current.all === 'open' && count <= EXPAND_CAP) expandAll();
        else for (const path of open) if (!root.data.entries.has(path)) loadFolder(path);
      },
      (error: unknown) => {
        if (mine !== generation.current) return;
        if (stale(error)) onStale();
        else setRootError(failure(error));
      },
    );
  }, [core, site, preview, onStale, clear, loadFolder, expandAll, setData, setOpen, setRootError]);

  const toggle = useCallback(
    (path: string, on: boolean) => {
      opened.current = withToggled(opened.current, path, on);
      setOpen((set) => toggled(set, path, on));
      if (on && !data.entries.has(path)) loadFolder(path);
    },
    [data, loadFolder, setOpen],
  );

  const openAll = useCallback(() => {
    opened.current = allFolders('open');
    expandAll();
  }, [expandAll]);
  const collapseAll = useCallback(() => {
    opened.current = allFolders('closed');
    setOpen(new Set());
  }, [setOpen]);
  const { loading, errors } = marks;
  const tools = { expanding, expandAll: openAll, collapseAll };
  return { data, open, loading, errors, rootError, loadRoot, loadFolder, toggle, ...tools };
}

/** How many pages of the list `of` were on screen, when more than one part of it was read; else 0. */
function useLongestList(list: ListState, of: string) {
  const length = useRef(0);
  const last = useRef(of);
  if (last.current !== of) length.current = 0;
  last.current = of;
  if (list.pages.length > PART) length.current = Math.min(list.pages.length, EXPAND_CAP);
  return length;
}

/** The flat list, 50 pages at a time, narrowed by a filter and a source. */
function useList(
  core: CoreClient,
  releases: Releases,
  query: { filter?: PagesFilter; source?: string },
  onStale: () => void,
) {
  const [list, setList] = useStateOf<ListState>(readOf(releases), emptyList);
  const { site, preview } = releases;
  const generation = useRef(0);
  const { filter, source } = query;
  const length = useLongestList(list, `${filter ?? ''}|${source ?? ''}`);

  const load = useCallback(
    (cursor?: string) => {
      const mine = cursor ? generation.current : (generation.current += 1);
      setList((current) => ({ ...(cursor ? current : emptyList()), loading: true, error: null }));
      const request = {
        preview,
        ...(!cursor && length.current > 0 ? { limit: length.current } : {}),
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
    [core, site, preview, filter, source, onStale, setList],
  );

  return { list, load, more: () => list.cursor && !list.loading && load(list.cursor) };
}

const noSearch = (): SearchState => ({ query: '', answer: null, loading: false, error: null });

/** The search, debounced, on the server: the matches and the folders above them. */
function useSearch(core: CoreClient, releases: Releases, query: string, source: string, onStale: () => void) {
  const [search, setSearch] = useStateOf<SearchState>(readOf(releases), noSearch);
  const { site, preview } = releases;
  const q = query.trim();
  useEffect(() => {
    if (q === '') {
      setSearch(noSearch());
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
  }, [core, site, preview, q, source, onStale, setSearch]);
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
  /** The preview whose folders and pages are on screen; null while they are read. */
  const rowsOf = tree.data.summaries.has(ROOT) ? releases.preview : null;
  /** Whether what the person looks at now (the tree, the list, the matches) was read for that preview. */
  const shown =
    rowsOf !== null &&
    (!wantsList || list.list.total !== null) &&
    (query.query.trim() === '' || search.answer !== null);
  return { tree, list, search, rowsOf, shown };
}

export type PagesData = ReturnType<typeof usePagesData>;
