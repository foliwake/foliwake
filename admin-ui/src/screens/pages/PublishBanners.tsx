// The banners of Pages above the list: the site's state, one result slot (the newest of a publication, a
// preview update and a cleared selection), the durable cache-update state and a failed preview update.
import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';

import type { Job, ReleasePage, SiteView } from '../../api/types';
import { ProblemList, problemSummary } from '../../components/problem-list';
import type { Outcome } from '../../recovery/outcome';
import { CACHE, commitOfJob } from '../../recovery/target';
import { useRecovery } from '../../recovery/use-recovery';
import { RecoverAction } from '../../recovery/RecoverAction';
import { isCommitUnknown } from '../../publication-state';
import { SiteDiagnostics, whenPrepared } from '../shared';
import { PreviewProgress } from '../path/PreviewProgress';
import { STEP_LABEL } from '../path/step-labels';
import { TakeOutcome } from '../path/TakeOutcome';
import type { SitePath } from '../path/use-site-path';
import { LiveChangeResult } from '../live-change/LiveChangeResult';
import { LiveDeliveryNote } from './delivery';
import type { PagesLiveChanges } from './live-changes';
import { textButton } from './links';
import { PublishResult } from './PublishResult';
import { type ResultTimes, newestResult } from './result-slot';

import { Alert, AlertDescription } from '@/components/ui/alert';

/** The site cannot publish yet, its diagnostics, and a failed operation request. */
export function SiteNotices({ site, ops }: { site: SiteView; ops: SitePath['ops'] }) {
  return (
    <>
      {site.binding.status === 'unbound' && !site.problem ? (
        <Alert variant="warning" className="mb-4" data-testid="site-binding" role="status">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>
            <p>
              <strong>Not initialized.</strong> This site has no publication storage yet, so nothing can be prepared or
              published. Run <code className="font-mono text-xs">foliwake code prepare --site {site.id} --wait</code>{' '}
              (version 1) on the server first. (A website added with Set up a website does this in its Prepare storage
              step.)
            </p>
          </AlertDescription>
        </Alert>
      ) : null}
      <SiteDiagnostics site={site} />
      {ops.error ? (
        <Alert variant="destructive" className="mb-4" role="alert" data-testid="operation-error">
          <CircleAlert aria-hidden="true" />
          <AlertDescription>
            <p>{ops.error}</p>
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

/** When each result Pages could show happened (result-slot.ts): the newest one is shown. */
function resultTimes(
  path: SitePath,
  followedPublish: Job | null,
  cleared: boolean,
  changes: PagesLiveChanges,
): ResultTimes {
  const take = path.take.resultJob?.state === 'succeeded' ? path.take.resultJob : null;
  return {
    running: path.runningPreview?.startedAt ?? null,
    take: take ? (take.finishedAt ?? take.startedAt) : null,
    publish: followedPublish?.startedAt ?? null,
    change: changes.live.change?.startedAt ?? null,
    cleared: cleared ? (path.view?.preview?.at ?? null) : null,
  };
}

/**
 * One result slot (the newest of a publication, a preview update, a change to live made here and a
 * cleared selection replaces the others), then the durable cache-update state of live. A publication's
 * result carries its Undo (PublishResult's `actions`).
 */
export function PublishBanners({
  site,
  path,
  view,
  followed,
  followedPublish,
  dismissPublish,
  runningPublish,
  cleared,
  setCleared,
  startPreview,
  changes,
}: {
  site: SiteView;
  path: SitePath;
  view: SitePath['view'];
  followed: { publish: { id: string; pages: ReleasePage[] } | null };
  followedPublish: Job | null;
  dismissPublish: () => void;
  runningPublish: Job | null;
  cleared: boolean;
  setCleared: (cleared: boolean) => void;
  startPreview: () => void;
  changes: PagesLiveChanges;
}) {
  const publish = followedPublish && followed.publish ? followedPublish : null;
  const shown = newestResult(resultTimes(path, publish, cleared, changes));
  const change = changes.live.change;
  const reload = () => void path.loadRelease();
  return (
    <>
      {shown === 'publish' && publish && followed.publish ? (
        <PublishResult
          job={publish}
          pages={followed.publish.pages}
          view={view}
          onDismiss={dismissPublish}
          onSettled={reload}
          actions={changes.undoFor(publish)}
        />
      ) : null}
      {shown === 'change' && change ? (
        <LiveChangeResult
          change={change}
          liveUrl={view?.links.live.base ? `${view.links.live.base}/` : null}
          onDismiss={changes.live.dismiss}
          onSettled={() => void changes.live.reread()}
        />
      ) : null}
      {shown === 'take' ? (
        <TakeOutcome path={path} pages={view?.pages ?? []} cleared={cleared} onFetchAgain={startPreview} />
      ) : null}
      {shown === 'cleared' ? <SelectionCleared onDismiss={() => setCleared(false)} /> : null}
      <DurableDelivery
        site={site}
        view={view}
        followedPublish={followedPublish}
        runningPublish={runningPublish}
        onSettled={reload}
      />
    </>
  );
}

/** A new preview (made here or elsewhere) cleared the selection made in the previous one. */
function SelectionCleared({ onDismiss }: { onDismiss: () => void }) {
  return (
    <Alert variant="info" className="mb-4" role="status" data-testid="selection-cleared">
      <Info aria-hidden="true" />
      <AlertDescription>
        <p>
          <strong>Preview updated.</strong> Your selection was reset: every page to publish is ticked again. Review them
          before you publish.{' '}
          <button type="button" className={textButton} onClick={onDismiss}>
            Dismiss
          </button>
        </p>
      </AlertDescription>
    </Alert>
  );
}

/** What finishing the cache update came to, once live no longer waits for it. */
function CacheFinished({ outcome, onDismiss }: { outcome: Outcome; onDismiss: () => void }) {
  return (
    <Alert variant="info" className="mb-4" role="status" data-testid="live-delivery-finished">
      <CircleCheck aria-hidden="true" />
      <AlertDescription>
        <p>
          <strong>{outcome.text}</strong>{' '}
          <button type="button" className={textButton} onClick={onDismiss}>
            Dismiss
          </button>
        </p>
      </AlertDescription>
    </Alert>
  );
}

/**
 * W3: the durable cache-update state of live (pending or unknown; a completed one is a line of card 3),
 * unless the followed publication already says the same about the same release.
 */
function DurableDelivery({
  site,
  view,
  followedPublish,
  runningPublish,
  onSettled,
}: {
  site: SiteView;
  view: SitePath['view'];
  followedPublish: Job | null;
  runningPublish: Job | null;
  onSettled: () => void;
}) {
  const { mine, recovery } = useRecovery(site.id, CACHE);
  const delivery = view?.live?.delivery;
  // The followed publication's own result says that its commit is not known.
  if (delivery?.state === 'unknown' && followedPublish && isCommitUnknown(followedPublish)) return null;
  const waits = delivery?.state === 'pending' || delivery?.state === 'unknown';
  if (!view?.live || !delivery) return null;
  const followedSays = followedPublish?.delivery;
  if (followedSays && followedSays.siteRelease === view.live.release && followedSays.state === delivery.state)
    return null;
  if (!waits)
    return mine.step === 'ended' ? <CacheFinished outcome={mine.outcome} onDismiss={recovery.forget} /> : null;
  return (
    <LiveDeliveryNote
      site={site}
      delivery={delivery}
      generation={view.live.generation}
      finishing={Boolean(runningPublish)}
      onSettled={onSettled}
    />
  );
}

/** The last preview update failed: why, and that the preview and live are unchanged. */
export function AttemptFailed({
  view,
  runningPreview,
  followedPreview,
  ops,
  onSettled,
}: {
  view: SitePath['view'];
  runningPreview: Job | null;
  followedPreview: Job | null;
  ops: SitePath['ops'];
  onSettled: () => void;
}) {
  const attempt = view?.lastAttempt ?? null;
  const newest = ops.jobs.find((job) => job.kind === 'preview');
  const unknown = newest && isCommitUnknown(newest) ? newest : null;
  const attemptFailed = attempt && (attempt.outcome === 'failed' || attempt.outcome === 'cancelled') && !runningPreview;
  return (
    <>
      {attemptFailed && attempt ? (
        <Alert variant="destructive" className="mb-4" role="alert" data-testid="attempt-failed">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>
            {attempt.problems?.length ? (
              <>
                <p data-testid="attempt-headline">
                  <strong>Preview not updated{attempt.step ? ` at “${STEP_LABEL[attempt.step]}”` : ''}</strong> ·
                  published pages unchanged · {problemSummary(attempt.problems)} ({whenPrepared(attempt.at)})
                </p>
                <ProblemList
                  problems={attempt.problems}
                  testId="attempt-problems"
                  support={
                    <>
                      {attempt.code ? `${attempt.code} · ` : ''}
                      {attempt.at} · <span data-testid="attempt-reason">{attempt.message}</span>
                    </>
                  }
                />
              </>
            ) : (
              <p>
                <strong>The last preview update failed{attempt.step ? ` at “${STEP_LABEL[attempt.step]}”` : ''}</strong>{' '}
                ({whenPrepared(attempt.at)}). Reason: <span data-testid="attempt-reason">{attempt.message}</span>
              </p>
            )}
            <p>
              {unknown
                ? 'Live is unchanged; whether the preview changed is not known yet.'
                : view?.preview
                  ? `The preview and live are unchanged: the older preview prepared ${whenPrepared(view.preview.at)} stays.`
                  : 'The preview and live are unchanged.'}
            </p>
            {unknown ? (
              <RecoverAction
                siteId={unknown.site}
                target={commitOfJob(unknown)}
                onSettled={onSettled}
                announces={false}
              />
            ) : null}
            {followedPreview && followedPreview.state !== 'running' && followedPreview.state !== 'succeeded' ? (
              <PreviewProgress job={followedPreview} jobs={ops.jobs} />
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}
