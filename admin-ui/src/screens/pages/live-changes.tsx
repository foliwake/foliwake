// The changes to live Pages offers besides publishing: «Undo» of the last publication (the version before it
// made live again; the server says whether there is one, `live.undo`) and «Take off live…» for one page (its drawer).
// Both are confirmed first (../live-change/), both expect the live version this screen showed, so the server
// refuses them when live moved on, and both are only for roles that may (Undo: `release.rollback`; taking a page
// off live: `publish.live`, like publishing).
import { useState } from 'react';

import type { ReleasePage, SiteView } from '../../api/types';
import { RollbackDialog, type RollbackRequest } from '../live-change/RollbackDialog';
import { liveHostOf, roleReason, versionName } from '../live-change/texts';
import { UnpublishDialog } from '../live-change/UnpublishDialog';
import { useCore, useLiveChange, useSiteAccess } from '../live-change/use-live-change';
import type { SitePath } from '../path/use-site-path';
import { pageName } from './status';

/** What a drawer shows for taking its page off live: the action, or why it is not offered. */
export interface UnpublishOffer {
  reason: string | null;
  onOpen: () => void;
}

/** «Undo» of the last publication, in the strip (LiveStation.tsx). */
export interface UndoOffer {
  /** Why it cannot be used just now. */
  reason: string | null;
  onOpen: () => void;
}

/** Back to version `before`, from the live `release` the screen shows. */
function undoRequest(release: string, before: number): RollbackRequest {
  const what = versionName(before);
  return {
    target: { before: release },
    expectLive: release,
    title: `Undo the last publication: make ${what} live again?`,
    confirmLabel: `Make ${what} live`,
    what,
  };
}

export function usePagesLiveChanges(site: SiteView, view: SitePath['view'], loadRelease: () => Promise<void>) {
  const core = useCore();
  const access = useSiteAccess(site.id);
  const live = useLiveChange(site.id, () => void loadRelease());
  const [undo, setUndo] = useState<RollbackRequest | null>(null);
  const [unpublishing, setUnpublishing] = useState<{ page: ReleasePage; expectLive: string } | null>(null);
  const liveNow = view?.live?.release ?? null;
  const busy = live.running ? 'Another change to live is running; wait until it ends.' : null;

  const undoOffer = (): UndoOffer | null => {
    const now = view?.live;
    // Nothing to go back to, or a role that may not: History says which one may.
    if (!now?.undo || roleReason(access, 'release.rollback') !== null) return null;
    const { release, undo: before } = now;
    return { reason: busy, onOpen: () => setUndo(undoRequest(release, before.generation)) };
  };
  const unpublishFor = (page: ReleasePage): UnpublishOffer | null => {
    if (page.livePath === null) return null;
    const reason = roleReason(access, 'publish.live') ?? busy ?? (liveNow ? null : 'Nothing is live yet.');
    return { reason, onOpen: () => liveNow && setUnpublishing({ page, expectLive: liveNow }) };
  };
  const confirmUndo = (to: string, expectLive: string, kind: 'rollback' | 'offline') => {
    const what = undo?.what ?? versionName(null);
    setUndo(null);
    void live.start(kind, what, () => core.rollback(site.id, to, expectLive));
  };
  const confirmUnpublish = (page: ReleasePage, expectLive: string) => {
    setUnpublishing(null);
    void live.start('unpublish', `“${pageName(page)}”`, () => core.unpublish(site.id, [page.pageId], expectLive));
  };
  return {
    site,
    live,
    liveNow,
    undo,
    setUndo,
    unpublishing,
    setUnpublishing,
    undoOffer: undoOffer(),
    unpublishFor,
    confirmUndo,
    confirmUnpublish,
  };
}

export type PagesLiveChanges = ReturnType<typeof usePagesLiveChanges>;

/** The confirmations of Undo and of taking a page off live, while one is open. */
export function PagesLiveDialogs({ state, view }: { state: PagesLiveChanges; view: SitePath['view'] }) {
  const { site, undo, setUndo, unpublishing, setUnpublishing, confirmUndo, confirmUnpublish } = state;
  const liveHost = liveHostOf(site, view?.links.live.base ?? null);
  return (
    <>
      {undo ? (
        <RollbackDialog
          siteId={site.id}
          request={undo}
          liveHost={liveHost}
          onClose={() => setUndo(null)}
          onConfirm={confirmUndo}
        />
      ) : null}
      {unpublishing ? (
        <UnpublishDialog
          page={unpublishing.page}
          liveHost={liveHost}
          expectLive={unpublishing.expectLive}
          onClose={() => setUnpublishing(null)}
          onConfirm={() => confirmUnpublish(unpublishing.page, unpublishing.expectLive)}
        />
      ) : null}
    </>
  );
}
