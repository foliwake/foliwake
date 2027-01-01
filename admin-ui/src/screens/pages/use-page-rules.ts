// The selection of Pages (select-rules.ts): it starts as every page to publish and stays as the person made it
// (kept-selection.ts). A new preview closes an open confirmation, and the screen says so. The confirmation asks the
// server what the selection resolves to in the reviewed preview (`channels.changes` with `select`), and publishes
// exactly the pages it lists.
//
// The rows on screen, the kept selection, its resolution on the server and the confirmation are one decision (the
// site, the reviewed preview, the revision of what was said). What was said about rows of another preview is not
// taken, and a resolution or a confirmation of another decision counts for nothing, however late it comes.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { PageAnswer } from '../../api/pages-types';
import type { ExpectedVersion, ReleasePage, SiteView } from '../../api/types';
import type { SitePath } from '../path/use-site-path';
import {
  type Decision,
  type KeptSelection,
  keep,
  keptSelection,
  said,
  sameDecision,
  withPreview,
} from './kept-selection';
import {
  type PageRef,
  type Selection,
  ROOT,
  everything,
  fittedTo,
  folderState,
  isPageSelected,
  nothing,
  parentOf,
  publishableNow,
  selectedCount,
  setFolder,
  setPages,
  settled,
  toSelect,
} from './select-rules';

/** What the confirmation shows and the publish request sends. */
export interface PublishRequest {
  /** What it confirms; once the screen stands for another decision, it is closed. */
  decision: Decision;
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
function useKeptSelection(site: string): [KeptSelection, (change: Change) => void] {
  const [, drawAgain] = useState(0);
  const update = useCallback(
    (change: Change) => {
      const before = keptSelection(site);
      if (keep(site, change(before)) !== before) drawAgain((times) => times + 1);
    },
    [site],
  );
  return [keptSelection(site), update];
}

/** The resolution being waited for, and the confirmation it gave: each counts only for the decision on screen. */
function useConfirmation(now: Decision) {
  const [pending, setPending] = useState<Decision | null>(null);
  const [confirm, setConfirm] = useState<PublishRequest | null>(null);
  const [failed, setFailed] = useState<{ decision: Decision; message: string } | null>(null);
  const onScreen = useRef(now);
  onScreen.current = now;

  const isNow = (decision: Decision) => sameDecision(decision, onScreen.current);
  const begin = () => {
    setFailed(null);
    setPending(now);
    return now;
  };
  /** The resolution of `decision` ended; `take` runs only when that is still the decision on screen. */
  const end = (decision: Decision, take: () => void) => {
    setPending((current) => (current !== null && sameDecision(current, decision) ? null : current));
    if (isNow(decision)) take();
  };
  const fail = (message: string) => setFailed({ decision: onScreen.current, message });
  const ofNow = <T extends { decision: Decision }>(one: T | null) =>
    one !== null && sameDecision(one.decision, now) ? one : null;
  return {
    begin,
    end,
    fail,
    setConfirm,
    /** One was open, also when it no longer counts. */
    wasOpen: confirm !== null,
    confirm: ofNow(confirm),
    resolving: pending !== null && sameDecision(pending, now),
    resolveError: ofNow(failed)?.message ?? null,
  };
}

/**
 * What was said (`chosen`) as it applies to the preview of `view`. `folderOf`: its pages in their folders, null until
 * it is read; `fitted`: what it has of the selection; `selection`: what of that can be published now. A page that is live
 * already, say, is not in it, and not forgotten.
 */
function useFitted(view: SitePath['view'], folders: ReadonlyMap<string, string>, chosen: Selection) {
  const folderOf = useMemo(() => {
    const inPreview = (view?.pages ?? []).filter((page) => page.previewPath !== null);
    return view && new Map(inPreview.map((page) => [page.pageId, folders.get(page.pageId) ?? ROOT]));
  }, [view, folders]);
  const fitted = useMemo(() => (folderOf ? fittedTo(chosen, folderOf) : chosen), [folderOf, chosen]);
  const selection = useMemo(() => {
    if (view === null) return fitted;
    const publishable = view.pages.filter((page) => page.selectable).map((page) => page.pageId);
    return publishableNow(fitted, new Set(publishable));
  }, [view, fitted]);
  return { folderOf, fitted, selection };
}

/** `rowsOf`: the preview the rows on screen are of; null while they are read. */
export function usePageRules(
  site: SiteView,
  view: SitePath['view'],
  toPublish: (folder: string) => number | undefined,
  rowsOf: string | null,
) {
  const [kept, update] = useKeptSelection(site.id);
  const { carried, useSelected } = kept;
  const previewRelease = view?.preview?.release ?? null;
  const confirmation = useConfirmation({ site: site.id, preview: previewRelease, revision: kept.revision });
  const { setConfirm } = confirmation;
  const confirming = useRef(false);
  confirming.current = confirmation.wasOpen;
  useEffect(() => {
    update((state) => withPreview(state, previewRelease, confirming.current));
    setConfirm(null);
  }, [previewRelease, update, setConfirm]);

  const folders = useMemo(() => releaseFolders(view?.pages ?? []), [view]);
  const { folderOf, fitted, selection } = useFitted(view, folders, kept.selection);

  /** The release view's pages the selection publishes (for the blocked reasons and the stale-source opt-in). */
  const selectedPages = useMemo(() => {
    const isOn = (page: ReleasePage) =>
      isPageSelected(selection, { id: page.pageId, folder: folders.get(page.pageId) ?? ROOT });
    return (view?.pages ?? []).filter((page) => page.selectable && isOn(page));
  }, [view, folders, selection]);

  const setCarried = useCallback((on: boolean) => update((state) => ({ ...state, carried: on })), [update]);
  /** Takes what was said about pages as the preview `of` shows them. */
  const edit = useCallback(
    (of: string | null, change: (current: Selection) => Selection) =>
      update((state) => {
        const current = folderOf ? settled(state.selection, folderOf) : state.selection;
        return said(state, of, { selection: change(current) });
      }),
    [update, folderOf],
  );
  const editRows = (change: (current: Selection) => Selection) => edit(rowsOf, change);
  const setUseSelected = (change: (list: string[]) => string[]) =>
    update((state) => said(state, previewRelease, { useSelected: change([...state.useSelected]) }));

  const count = selectedCount(selection, toPublish) ?? selectedPages.length;

  return {
    ...confirmation,
    selection,
    selectedPages,
    count,
    useSelected: [...useSelected],
    setUseSelected,
    carried,
    setCarried,
    /** The rows, the selection and the release view are of one preview: only then can it be published. */
    isOne: previewRelease !== null && kept.release === previewRelease && rowsOf === previewRelease,
    isChecked: (page: PageAnswer) => isPageSelected(selection, refOf(page)),
    setPages: (pages: readonly PageAnswer[], on: boolean) => editRows((s) => setPages(s, pages.map(refOf), on)),
    /** The drawer's tick of one page of the release view. */
    toggle: (pageId: string, on: boolean) =>
      edit(previewRelease, (s) => setPages(s, [{ id: pageId, folder: folders.get(pageId) ?? ROOT }], on)),
    folderState: (path: string) => folderState(selection, path),
    setFolder: (path: string, on: boolean) => editRows((s) => setFolder(s, path, on)),
    selectAll: () => editRows(() => everything()),
    selectNone: () => editRows(() => nothing()),
    /** As it was said: the server leaves out what cannot be published, and keeps out what was excluded. */
    select: toSelect(fitted),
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
