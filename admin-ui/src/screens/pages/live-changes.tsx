// The changes to live Pages offers besides publishing: «Undo» of the last publication (the version before it
// made live again; the server says whether there is one, `live.undo`) and «Take off live…» for one page (its drawer).
// Both are confirmed first (../live-change/) and expect the live version this screen showed: when live moved on, the
// question closes, and the server refuses it too. Both are only for roles that may (Undo: `release.rollback`; taking
// a page off live: `publish.live`, like publishing).
import type { ReleasePage, SiteView } from '../../api/types';
import { RollbackDialog, type RollbackRequest } from '../live-change/RollbackDialog';
import { liveHostOf, roleReason, versionName } from '../live-change/texts';
import { UnpublishDialog } from '../live-change/UnpublishDialog';
import { useCore, useLiveChange, useSiteAccess } from '../live-change/use-live-change';
import { useQuestion } from '../live-change/use-question';
import type { SitePath } from '../path/use-site-path';
import { pageName } from './status';

/** What a drawer shows for taking its page off live: the action, or why it is not offered. */
export interface UnpublishOffer {
  reason: string | null;
  /** It is the only page of live: then it takes the site offline, and is called so. */
  isLast: boolean;
  onOpen: () => void;
}

interface Unpublishing {
  page: ReleasePage;
  expectLive: string;
  isLast: boolean | null;
}

const aboutOf = ({ expectLive }: { expectLive: string }) => expectLive;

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

/** `view`: the newest release view, for what is live now. */
export function usePagesLiveChanges(site: SiteView, view: SitePath['now'], loadRelease: () => Promise<unknown>) {
  const core = useCore();
  const access = useSiteAccess(site.id);
  const live = useLiveChange(site.id, () => void loadRelease());
  const liveNow = view?.live?.release ?? null;
  const undo = useQuestion<RollbackRequest>(liveNow, aboutOf);
  const unpublishing = useQuestion<Unpublishing>(liveNow, aboutOf);
  const busy = live.running ? 'Another change to live is running; wait until it ends.' : null;

  const undoOffer = (): UndoOffer | null => {
    const now = view?.live;
    // Nothing to go back to, or a role that may not: History says which one may.
    if (!now?.undo || roleReason(access, 'release.rollback') !== null) return null;
    const { release, undo: before } = now;
    return { reason: busy, onOpen: () => undo.ask(undoRequest(release, before.generation)) };
  };
  const unpublishFor = (page: ReleasePage): UnpublishOffer | null => {
    if (page.livePath === null) return null;
    const reason = roleReason(access, 'publish.live') ?? busy ?? (liveNow ? null : 'Nothing is live yet.');
    const isLast = view?.live?.pages == null ? null : view.live.lastPage === page.pageId;
    const open = () => liveNow && unpublishing.ask({ page, expectLive: liveNow, isLast });
    return { reason, isLast: isLast === true, onOpen: open };
  };
  const confirmUndo = (to: string, expectLive: string, kind: 'rollback' | 'offline') => {
    const what = undo.request?.what ?? versionName(null);
    undo.close();
    void live.start(kind, what, () => core.rollback(site.id, to, expectLive));
  };
  const confirmUnpublish = ({ page, expectLive, isLast }: Unpublishing) => {
    unpublishing.close();
    const kind = isLast ? 'offline' : 'unpublish';
    void live.start(kind, `“${pageName(page)}”`, () => core.unpublish(site.id, [page.pageId], expectLive));
  };
  return {
    site,
    live,
    liveNow,
    undo,
    unpublishing,
    /** A question is open. */
    isAsking: undo.request !== null || unpublishing.request !== null,
    /** One closed by itself: somebody else changed live. */
    isClosed: undo.isClosed || unpublishing.isClosed,
    undoOffer: undoOffer(),
    unpublishFor,
    confirmUndo,
    confirmUnpublish,
  };
}

export type PagesLiveChanges = ReturnType<typeof usePagesLiveChanges>;

/** The confirmations of Undo and of taking a page off live, while one is open. */
export function PagesLiveDialogs({ state, view }: { state: PagesLiveChanges; view: SitePath['now'] }) {
  const { site, undo, unpublishing, confirmUndo, confirmUnpublish } = state;
  const liveHost = liveHostOf(site, view?.links.live.base ?? null);
  return (
    <>
      {undo.request ? (
        <RollbackDialog
          siteId={site.id}
          request={undo.request}
          liveHost={liveHost}
          onClose={undo.close}
          onConfirm={confirmUndo}
        />
      ) : null}
      {unpublishing.request ? (
        <UnpublishDialog
          {...unpublishing.request}
          liveHost={liveHost}
          onClose={unpublishing.close}
          onConfirm={() => unpublishing.request && confirmUnpublish(unpublishing.request)}
        />
      ) : null}
    </>
  );
}
