// The changes to live Pages offers besides publishing: «Undo» of the last publication, in the strip (the version
// before it made live again; the server says whether there is one) and «Take off live…» for one page (its drawer).
// Both are confirmed first (../live-change/), both expect the live version this screen showed, so the server refuses
// them when live moved on, and both are offered only to roles that may (Undo: `release.rollback`; taking a page off
// live: `publish.live`, like publishing); the others see them disabled, with the reason.
import { useState } from 'react';

import type { ReleasePage, SiteView } from '../../api/types';
import { RollbackDialog, type RollbackRequest } from '../live-change/RollbackDialog';
import { liveHostOf, roleReason, undoLabel, versionName } from '../live-change/texts';
import { UnpublishDialog } from '../live-change/UnpublishDialog';
import { useCore, useLiveChange, useSiteAccess } from '../live-change/use-live-change';
import type { SitePath } from '../path/use-site-path';
import { pageName } from './status';

import { ICON } from '@/components/icons';
import { Button } from '@/components/ui/button';

type View = NonNullable<SitePath['view']>;

/** What a drawer shows for taking its page off live: the action, or why it is not offered. */
export interface UnpublishOffer {
  reason: string | null;
  onOpen: () => void;
}

interface Unpublishing {
  page: ReleasePage;
  expectLive: string;
  /** It is the only page of live. */
  isLast: boolean;
}

function undoRequest(release: string, generation: number): RollbackRequest {
  const what = versionName(generation - 1);
  return {
    target: { before: release },
    expectLive: release,
    title: `Undo this publication: make ${what} live again?`,
    confirmLabel: `Make ${what} live`,
    what,
  };
}

export function usePagesLiveChanges(site: SiteView, { view, newer, runningPublish, loadRelease }: SitePath) {
  const core = useCore();
  const access = useSiteAccess(site.id);
  const live = useLiveChange(site.id, () => void loadRelease());
  const [undo, setUndo] = useState<RollbackRequest | null>(null);
  const [unpublishing, setUnpublishing] = useState<Unpublishing | null>(null);
  const liveNow = view?.live?.release ?? null;
  const busy = live.running ? 'Another change to live is running; wait until it ends.' : null;

  const undoOf = ({ release, generation, undoable }: NonNullable<View['live']>) => {
    if (!undoable) return null;
    const reason = roleReason(access, 'release.rollback') ?? busy;
    const open = () => setUndo(undoRequest(release, generation));
    return <UndoAction label={undoLabel(generation)} reason={reason} onOpen={open} />;
  };
  const unpublishFor = (page: ReleasePage): UnpublishOffer | null => {
    if (page.livePath === null) return null;
    const notNow = newer ? 'A newer preview is ready: show it first.' : liveNow ? null : 'Nothing is live yet.';
    const reason = roleReason(access, 'publish.live') ?? busy ?? notNow;
    const isLast = view?.live?.ownPages === 1 && !page.shared;
    return { reason, onOpen: () => liveNow && setUnpublishing({ page, expectLive: liveNow, isLast }) };
  };
  const confirmUndo = (to: string, expectLive: string) => {
    const what = undo?.what ?? versionName(null);
    setUndo(null);
    void live.start('rollback', what, () => core.rollback(site.id, to, expectLive));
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
    undoAction: view?.live && !runningPublish ? undoOf(view.live) : null,
    unpublishFor,
    confirmUndo,
    confirmUnpublish,
  };
}

export type PagesLiveChanges = ReturnType<typeof usePagesLiveChanges>;

function UndoAction({ label, reason, onOpen }: { label: string; reason: string | null; onOpen: () => void }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-testid="undo-publication">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-auto min-h-8 py-1 text-left whitespace-normal"
        disabled={reason !== null}
        onClick={onOpen}
        data-testid="undo-button"
      >
        <ICON.rollback aria-hidden="true" />
        {label}
      </Button>
      {reason ? (
        <span className="text-muted-foreground text-xs" data-testid="undo-reason">
          {reason}
        </span>
      ) : null}
    </span>
  );
}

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
          {...unpublishing}
          liveHost={liveHost}
          onClose={() => setUnpublishing(null)}
          onConfirm={() => confirmUnpublish(unpublishing.page, unpublishing.expectLive)}
        />
      ) : null}
    </>
  );
}
