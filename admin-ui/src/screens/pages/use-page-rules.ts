// The selection of Pages (select-rules.ts): it starts as every page to publish, belongs to the site and to the
// preview it was made in, and a new preview resets it (and closes an open confirmation), saying so when it
// had been changed by hand. Nothing else does (kept-selection.ts). The confirmation asks the server what the
// selection resolves to in the reviewed preview (`channels.changes` with `select`), and publishes exactly the pages
// it lists.
//
// The rows on screen, the kept selection, its resolution on the server and the confirmation are one decision (the
// site, the reviewed preview, live as it was seen, the revision of what was said). When somebody else changes live, a
// confirmation closes and the screen says why. What was said about rows of another preview is not
// taken, and a resolution or a confirmation of another decision counts for nothing, however late it comes.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { CoreClient } from '../../api/core';
import type { PageAnswer } from '../../api/pages-types';
import type { ExpectedVersion, ReleasePage, SiteView } from '../../api/types';
import { LIVE_MOVED } from '../live-change/texts';
import type { SitePath } from '../path/use-site-path';
import {
  type Decision,
  type KeptSelection,
  keep,
  keptSelection,
  said,
  sameDecision,
  startedAnew,
  withPreview,
} from './kept-selection';
import {
  type PageRef,
  type Selection,
  everything,
  folderState,
  isEverything,
  isPageSelected,
  nothing,
  publishableNow,
  selectedCount,
  setFolder,
  setPages,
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
  /** It was confirmed, and its publication is not followed yet. */
  isSent?: boolean;
}

const refOf = (page: Pick<PageAnswer, 'id' | 'folder'>): PageRef => ({ id: page.id, folder: page.folder });
const refOfListed = (page: ReleasePage): PageRef => ({ id: page.pageId, folder: page.folder });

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
  const [failed, setFailed] = useState<{ decision: Decision; message: string | null } | null>(null);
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
  /** `message` null: the server has a newer preview, and the line that offers it says enough. */
  const fail = (message: string | null) => setFailed({ decision: onScreen.current, message });
  const asked = confirm?.isSent ? null : (confirm?.decision ?? pending);
  useEffect(() => {
    if (asked === null || asked.live === now.live) return;
    setConfirm(null);
    setPending(null);
    fail(LIVE_MOVED);
  }, [asked, now.live]);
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
    /** Something was asked about what is on screen, and is not over. */
    isAsking: [confirm?.decision, pending, failed?.decision].some((one) => one && sameDecision(one, now)),
  };
}

/** `rowsOf`: the preview the rows on screen are of; null while they are read. `live`: the live release now. */
export function usePageRules(
  site: SiteView,
  view: SitePath['view'],
  toPublish: (folder: string) => number | undefined,
  rowsOf: string | null,
  live: string | null,
) {
  const [kept, update] = useKeptSelection(site.id);
  const { cleared, useSelected } = kept;
  const previewRelease = view?.preview?.release ?? null;
  const confirmation = useConfirmation({ site: site.id, preview: previewRelease, live, revision: kept.revision });
  const { setConfirm } = confirmation;
  const confirming = useRef(false);
  confirming.current = confirmation.wasOpen;
  useEffect(() => {
    update((state) => withPreview(state, previewRelease, confirming.current));
    setConfirm(null);
  }, [previewRelease, update, setConfirm]);

  /** What of the selection can be published now. A page that is live already, say, is not in it, and not forgotten. */
  const selection = useMemo(() => {
    if (view === null) return kept.selection;
    const publishable = view.pages.filter((page) => page.selectable).map((page) => page.pageId);
    return publishableNow(kept.selection, new Set(publishable));
  }, [view, kept.selection]);

  /** The release view's pages the selection publishes (for the blocked reasons and the stale-source opt-in). */
  const selectedPages = useMemo(() => {
    const isOn = (page: ReleasePage) => isPageSelected(selection, refOfListed(page));
    return (view?.pages ?? []).filter((page) => page.selectable && isOn(page));
  }, [view, selection]);

  const setCleared = useCallback((on: boolean) => update((state) => ({ ...state, cleared: on })), [update]);
  /** Takes what was said about pages as the preview `of` shows them. */
  const edit = useCallback(
    (of: string | null, change: (current: Selection) => Selection) =>
      update((state) => said(state, of, { selection: change(state.selection) })),
    [update],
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
    cleared,
    setCleared,
    /** A tick was changed, or something was asked with the ticks as they are. */
    isChosen: !isEverything(kept.selection) || useSelected.length > 0 || confirmation.isAsking,
    startAnew: () => {
      setConfirm(null);
      update(startedAnew);
    },
    /** The rows, the selection and the release view are of one preview: only then can it be published. */
    isOne: previewRelease !== null && kept.release === previewRelease && rowsOf === previewRelease,
    isChecked: (page: PageAnswer) => isPageSelected(selection, refOf(page)),
    setPages: (pages: readonly PageAnswer[], on: boolean) => editRows((s) => setPages(s, pages.map(refOf), on)),
    /** The drawer's tick of one page of the release view. */
    toggle: (page: ReleasePage, on: boolean) => edit(previewRelease, (s) => setPages(s, [refOfListed(page)], on)),
    folderState: (path: string) => folderState(selection, path),
    setFolder: (path: string, on: boolean) => editRows((s) => setFolder(s, path, on)),
    selectAll: () => editRows(() => everything()),
    selectNone: () => editRows(() => nothing()),
    /** As it was said: the server leaves out what cannot be published, and keeps out what was excluded. */
    select: toSelect(kept.selection),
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
    folder: page.folder,
  };
}
