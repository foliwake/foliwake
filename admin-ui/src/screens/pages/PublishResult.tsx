// W3: the publication the author confirmed (phases: operations.tsx `publicationPhase`). Before the
// commit: "Publishing…" (live unchanged). At the commit: "published — cache update pending" with the
// live release, while the server continues the required final cache update (closing this page does not
// stop it). After the final acknowledgement: "Cache update complete". An update still not confirmed
// when the job ended is reported as such with the explicit recovery command — the publication stands;
// it is never shown as failed, delivered or rolled back.
import { CircleCheck, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import type { Job, ReleasePage, ReleaseView } from '../../api/types';
import { useApp } from '../../app-context';
import { Elapsed, REFUSAL, clock, overdueLine, publicationPhase, settledNote } from '../../operations';
import { SiteAddress } from '../path/SiteLink';
import { plural } from '../shared';
import { DeliveryTroubleshooting } from './delivery';

import { ICON } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

type View = Extract<ReleaseView, { available: true }>;

const code = 'bg-muted rounded px-1 py-0.5 font-mono text-xs';
const link = 'text-primary inline-flex items-center gap-1 font-medium underline-offset-4 hover:underline';

/** `actions`: more actions on a published result, after «Open live» (Pages' result slot, PublishBanners.tsx). */
export function PublishResult({
  job,
  pages,
  view,
  onDismiss,
  actions = null,
}: {
  job: Job;
  pages: ReleasePage[];
  view: View | null;
  onDismiss: () => void;
  actions?: ReactNode;
}) {
  const cacheConfigured = useApp().cdn.current !== 'none';
  const phase = publicationPhase(job);
  const delivery = job.delivery ?? null;
  const one = pages.length === 1 ? (view?.pages.find((p) => p.pageId === pages[0]?.pageId)?.links.live ?? null) : null;
  const live = one ?? (view?.links.live.base ? `${view.links.live.base}/` : null);
  const openLive = live ? (
    <>
      <a className={link} href={live} target="_blank" rel="noopener noreferrer" data-link="publish-live">
        Open live
        <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
      </a>{' '}
      <SiteAddress href={live} kind="publish-live" /> {actions}
    </>
  ) : (
    actions
  );
  const dismiss = (
    <Button type="button" variant="link" size="sm" onClick={onDismiss}>
      Dismiss
    </Button>
  );
  const release =
    delivery?.generation !== null && delivery?.generation !== undefined
      ? `version ${delivery.generation}`
      : 'the new version';
  const attrs = {
    'data-testid': 'publish-result',
    'data-state': job.state,
    'data-phase': phase,
    'data-delivery': delivery?.state ?? (phase === 'unconfirmed' ? 'pending' : 'none'),
  };
  const overdue = overdueLine(job);
  const overdueNote = overdue ? (
    <p data-testid="overdue" data-committed={String(overdue.committed)} className="font-semibold">
      {overdue.text}
    </p>
  ) : null;
  if (phase === 'preparing') {
    return (
      <Alert className="mb-4" role="status" {...attrs}>
        <Spinner />
        <AlertDescription>
          {overdueNote}
          <p>
            Publishing {plural(pages.length, 'page')}… <Elapsed job={job} />
          </p>
          <p className="text-muted-foreground text-xs">Live is unchanged until the publication commits.</p>
        </AlertDescription>
      </Alert>
    );
  }
  if (phase === 'committed') {
    return (
      <Alert variant="info" className="mb-4" role="status" {...attrs}>
        <CircleCheck aria-hidden="true" />
        <AlertDescription>
          {overdueNote}
          <p>
            <strong>{plural(pages.length, 'page')} published — cache update pending.</strong> {openLive}
          </p>
          <p data-testid="refresh-pending">
            Live is {release} since {clock(delivery?.committedAt)}. Visitors may briefly see the previous version until
            the cache update is complete (expected shortly after {clock(delivery?.finalAfter)}). The publication itself
            is done and is not rolled back; the cache update continues on the server even if you close this page.
          </p>
        </AlertDescription>
      </Alert>
    );
  }
  if (phase === 'noop') {
    return (
      <Alert variant="info" className="mb-4" role="status" {...attrs}>
        <CircleCheck aria-hidden="true" />
        <AlertDescription>
          <p>
            <strong>Already published.</strong> Live already has this version of {plural(pages.length, 'page')}; nothing
            was published again. {openLive} {dismiss}
          </p>
        </AlertDescription>
      </Alert>
    );
  }
  if (phase === 'delivered') {
    return (
      <Alert variant="info" className="mb-4" role="status" {...attrs}>
        <CircleCheck aria-hidden="true" />
        <AlertDescription>
          {overdueNote}
          <p>
            <strong>
              {plural(pages.length, 'page')} published.{delivery?.state === 'complete' ? ' Cache update complete.' : ''}
            </strong>{' '}
            {openLive} {dismiss}
          </p>
          {delivery?.state === 'complete' && delivery.settled ? (
            <p className="text-muted-foreground text-xs" data-testid="refresh-complete" data-settled="true">
              {delivery.settled.supersededBy === null ? `Live is ${release}. ` : ''}
              {settledNote(delivery)}
            </p>
          ) : delivery?.state === 'complete' ? (
            <p className="text-muted-foreground text-xs" data-testid="refresh-complete">
              Live is {release}; the final cache update was acknowledged at {clock(delivery.completedAt)}.
            </p>
          ) : delivery?.state === 'not_required' ? (
            <p className="text-muted-foreground text-xs" data-testid="refresh-not-required">
              Live is {release}.{' '}
              {cacheConfigured
                ? 'The cache was not updated: no cache purge token was configured for this website, so visitors may see the previous version until cached copies expire.'
                : 'No cache is configured, so there is nothing to update.'}
            </p>
          ) : null}
        </AlertDescription>
      </Alert>
    );
  }
  if (phase === 'unconfirmed') {
    return (
      <Alert variant="warning" className="mb-4" role="status" {...attrs}>
        <TriangleAlert aria-hidden="true" />
        <AlertDescription>
          <p>
            <strong>{plural(pages.length, 'page')} published.</strong> {openLive} {dismiss}
          </p>
          <p data-testid="refresh-pending">
            Cache update not confirmed yet. Live is {release} and stays published (nothing is rolled back); visitors may
            still see the previous version until the update is finished.
          </p>
          <p data-testid="recovery-action">
            To finish it, run <code className={code}>foliwake operation recover --wait</code> on the server, then Check
            now in step 1. It completes the cache update; it does not publish again.
          </p>
          <DeliveryTroubleshooting>
            {delivery?.reason ? (
              <p className="font-mono text-xs break-words" data-testid="refresh-reason">
                Reason: {delivery.reason}
              </p>
            ) : null}
            <p className="font-mono text-xs break-words">{job.message}</p>
          </DeliveryTroubleshooting>
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert variant="destructive" className="mb-4" role="alert" {...attrs}>
      <TriangleAlert aria-hidden="true" />
      <AlertDescription>
        <p>
          <strong>Not published.</strong>{' '}
          {(job.code && REFUSAL[job.code]) ??
            (job.state === 'cancelled' ? 'The publication was cancelled.' : 'The publication did not complete.')}{' '}
          {job.code && REFUSAL[job.code] ? 'Live is unchanged. Review the pages and select them again.' : ''} {dismiss}
        </p>
        <details className="text-sm">
          <summary className="text-muted-foreground hover:text-foreground w-fit cursor-pointer">
            Technical details
          </summary>
          <p className="font-mono text-xs break-words">{job.message}</p>
        </details>
      </AlertDescription>
    </Alert>
  );
}
