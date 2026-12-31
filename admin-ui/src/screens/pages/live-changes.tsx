// The changes to live Pages offers besides publishing: «Undo» on a publication's result (the version
// before it made live again) and «Take off live…» for one page (its drawer). Both are confirmed first
// (../live-change/), both expect the live version this screen showed, so the server refuses them when
// live moved on, and both are offered only to roles that may (Undo: `release.rollback`; taking a page
// off live: `publish.live`, like publishing); the others see them disabled, with the reason.
import { useState } from 'react';

import type { Job, ReleasePage, SiteView } from '../../api/types';
import { publicationPhase } from '../../publication-state';
import { RollbackDialog, type RollbackRequest } from '../live-change/RollbackDialog';
import { liveHostOf, roleReason, undoLabel, versionName } from '../live-change/texts';
import { UnpublishDialog } from '../live-change/UnpublishDialog';
import { useCore, useLiveChange, useSiteAccess } from '../live-change/use-live-change';
import type { SitePath } from '../path/use-site-path';
import { pageName } from './status';

import { ICON } from '@/components/icons';
import { Button } from '@/components/ui/button';

const UNDOABLE = new Set(['committed', 'delivered', 'unconfirmed']);

/** What a drawer shows for taking its page off live: the action, or why it is not offered. */
export interface UnpublishOffer {
  reason: string | null;
  onOpen: () => void;
}

/** The release a publication made live and its version number (null: it made none). */
function publishedBy(job: Job): { release: string; generation: number | null } | null {
  if (!UNDOABLE.has(publicationPhase(job))) return null;
  const release = job.delivery?.siteRelease ?? job.result?.siteRelease ?? null;
  return release ? { release, generation: job.delivery?.generation ?? job.result?.generation ?? null } : null;
}

function undoRequest(release: string, generation: number | null): RollbackRequest {
  const before = typeof generation === 'number' && generation > 1 ? generation - 1 : null;
  const what = versionName(before);
  return {
    target: { before: release },
    expectLive: release,
    title: `Undo this publication: make ${what} live again?`,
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

  const undoFor = (job: Job) => {
    const published = publishedBy(job);
    if (!published) return null;
    const moved = liveNow !== null && liveNow !== published.release;
    const reason =
      roleReason(access, 'release.rollback') ??
      busy ??
      (moved ? 'Live changed since this publication; choose a version in History instead.' : null);
    const open = () => setUndo(undoRequest(published.release, published.generation));
    return <UndoAction label={undoLabel(published.generation)} reason={reason} onOpen={open} />;
  };
  const unpublishFor = (page: ReleasePage): UnpublishOffer | null => {
    if (page.livePath === null) return null;
    const reason = roleReason(access, 'publish.live') ?? busy ?? (liveNow ? null : 'Nothing is live yet.');
    return { reason, onOpen: () => liveNow && setUnpublishing({ page, expectLive: liveNow }) };
  };
  const confirmUndo = (to: string, expectLive: string, accept?: string) => {
    const what = undo?.what ?? versionName(null);
    setUndo(null);
    void live.start('rollback', what, () => core.rollback(site.id, to, expectLive, accept));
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
    undoFor,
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
