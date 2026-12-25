// The selection of Pages (select-rules.ts): it starts as every page to publish, belongs to the site and to the
// preview it was made in, and a new preview resets it (and closes an open confirmation), saying so when it
// had been changed by hand. Leaving the screen and coming back does not (kept-selection.ts). The confirmation asks
// the server what the selection resolves to in the reviewed preview (`channels.changes` with `select`), and publishes
// exactly the pages it lists.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { PageAnswer } from '../../api/pages-types';
import type { ExpectedVersion, ReleasePage, SiteView } from '../../api/types';
import type { SitePath } from '../path/use-site-path';
import { type KeptSelection, keep, keptSelection, withPreview, withSelection } from './kept-selection';
import {
  type PageRef,
  type Selection,
  ROOT,
  everything,
  folderState,
  isPageSelected,
  keepPublishable,
  nothing,
  parentOf,
  selectedCount,
  setFolder,
  setPages,
  toSelect,
} from './select-rules';

/** What the confirmation shows and the publish request sends. */
export interface PublishRequest {
  pages: ReleasePage[];
  expect: ExpectedVersion;
  useSelected: string[];
  previewAt: string;
  /** Changed pages not selected: they stay unpublished. */
  others: number;
}

/** The folder each page of the release view is listed in, as the Pages API files it. */
export function releaseFolders(pages: readonly ReleasePage[]): Map<string, string> {
  const folders = new Set<string>();
  for (const page of pages)
    if (!page.shared) for (let f = parentOf(page.path); f !== ROOT; f = parentOf(f)) folders.add(f);
  const own = (page: ReleasePage) => (folders.has(page.path) ? page.path : parentOf(page.path));
  return new Map(pages.map((page) => [page.pageId, page.shared ? ROOT : own(page)]));
}

const refOf = (page: Pick<PageAnswer, 'id' | 'folder'>): PageRef => ({ id: page.id, folder: page.folder });

type Change = (state: KeptSelection) => KeptSelection;

/** The kept selection of the site, and how to change it. */
function useKeptSelection(site: SiteView): [KeptSelection, (change: Change) => void] {
  const [, drawAgain] = useState(0);
  const { id, problem } = site;
  const problemKey = problem ? JSON.stringify(problem) : null;
  const update = useCallback(
    (change: Change) => {
      const before = keptSelection(id, problemKey);
      if (keep(id, change(before)) !== before) drawAgain((times) => times + 1);
    },
    [id, problemKey],
  );
  return [keptSelection(id, problemKey), update];
}

export function usePageRules(
  site: SiteView,
  view: SitePath['view'],
  toPublish: (folder: string) => number | undefined,
) {
  const [kept, update] = useKeptSelection(site);
  const { selection, cleared } = kept;
  const [confirm, setConfirm] = useState<PublishRequest | null>(null);
  const [useSelected, setUseSelected] = useState<string[]>([]);
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);

  const previewRelease = view?.preview?.release ?? null;
  const confirming = useRef(false);
  confirming.current = confirm !== null;
  useEffect(() => {
    update((state) => withPreview(state, previewRelease, confirming.current));
    setConfirm(null);
  }, [previewRelease, update]);

  const folders = useMemo(() => releaseFolders(view?.pages ?? []), [view]);
  // A page that can no longer be published (it went live, or left the preview) drops out of the selection. Before
  // the release was read nothing is known about any page, so none drops out.
  useEffect(() => {
    if (view === null) return;
    const publishable = new Set(view.pages.filter((page) => page.selectable).map((page) => page.pageId));
    update((state) => withSelection(state, keepPublishable(state.selection, publishable)));
  }, [view, update]);

  /** The release view's pages the selection publishes (for the blocked reasons and the stale-source opt-in). */
  const selectedPages = useMemo(() => {
    const isOn = (page: ReleasePage) =>
      isPageSelected(selection, { id: page.pageId, folder: folders.get(page.pageId) ?? ROOT });
    return (view?.pages ?? []).filter((page) => page.selectable && isOn(page));
  }, [view, folders, selection]);

  const setCleared = useCallback((on: boolean) => update((state) => ({ ...state, cleared: on })), [update]);
  const edit = useCallback(
    (change: (current: Selection) => Selection) =>
      update((state) => ({ ...state, cleared: false, selection: change(state.selection) })),
    [update],
  );

  const count = selectedCount(selection, toPublish) ?? selectedPages.length;

  return {
    selection,
    selectedPages,
    count,
    confirm,
    setConfirm,
    useSelected,
    setUseSelected,
    cleared,
    setCleared,
    resolving,
    setResolving,
    resolveError,
    setResolveError,
    isChecked: (page: PageAnswer) => isPageSelected(selection, refOf(page)),
    setPages: (pages: readonly PageAnswer[], on: boolean) => edit((s) => setPages(s, pages.map(refOf), on)),
    /** The drawer's tick of one page of the release view. */
    toggle: (pageId: string, on: boolean) =>
      edit((s) => setPages(s, [{ id: pageId, folder: folders.get(pageId) ?? ROOT }], on)),
    folderState: (path: string) => folderState(selection, path),
    setFolder: (path: string, on: boolean) => edit((s) => setFolder(s, path, on)),
    selectAll: () => edit(() => everything()),
    selectNone: () => edit(() => nothing()),
    isPageSelected: (pageId: string) => isPageSelected(selection, { id: pageId, folder: folders.get(pageId) ?? ROOT }),
    select: toSelect(selection),
  };
}

export type PageRules = ReturnType<typeof usePageRules>;

/** What the selection resolves to in the reviewed preview, as the release view's pages for the dialog. */
export async function resolveSelection(
  core: CoreClient,
  site: SiteView,
  view: NonNullable<SitePath['view']>,
  rules: PageRules,
) {
  if (!view.expect || !view.preview || !rules.select) return null;
  const answer = await core.selectedChanges(site.id, view.expect.preview, rules.select);
  const byId = new Map(view.pages.map((page) => [page.pageId, page]));
  const pages = answer.selected
    .filter((page) => page.publishable)
    .map((page) => byId.get(page.id) ?? releasePageOf(page));
  return pages;
}

/** A page the release view does not list (it was read before this preview): the API's answer in its shape. */
function releasePageOf(page: PageAnswer): ReleasePage {
  return {
    pageId: page.id,
    title: page.title,
    path: page.path,
    previewPath: page.path,
    livePath: page.livePath,
    state: page.status,
    selectable: page.publishable,
    source: page.source,
    previewed: null,
    links: page.links,
    problem: null,
  };
}
