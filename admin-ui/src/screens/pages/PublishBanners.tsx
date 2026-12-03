// The banners of Pages above the list: the site's state, the followed publication, a cleared selection and a
// failed preview update.
import { CircleAlert, Info, TriangleAlert } from 'lucide-react';

import type { Job, ReleasePage, SiteView } from '../../api/types';
import { ProblemList, problemSummary } from '../../components/problem-list';
import { SiteDiagnostics, whenPrepared } from '../shared';
import { PreviewProgress } from '../path/PreviewProgress';
import { STEP_LABEL } from '../path/step-labels';
import { TakeOutcome } from '../path/TakeOutcome';
import type { SitePath } from '../path/use-site-path';
import { LiveDeliveryNote } from './delivery';
import { textButton } from './links';
import { PublishResult } from './PublishResult';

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
              (release 1) on the server first. (A website added with Set up a website does this in its Prepare storage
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

/** The followed publication, the durable cache-update state, a cleared selection and the fetch result. */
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
}) {
  return (
    <>
      {/* W3 publication progress first (mock: the delivery banner sits under the heading): commit, cache update, recovery. */}
      {followedPublish && followed.publish ? (
        <PublishResult job={followedPublish} pages={followed.publish.pages} view={view} onDismiss={dismissPublish} />
      ) : null}

      {/* W3: the durable state, unless the followed publication already says the same about the same release. */}
      {/* A completed or not-required cache update is one line of card 3 («Cache updated»); pending and unknown stay notes here. */}
      {view?.live?.delivery &&
      (view.live.delivery.state === 'pending' || view.live.delivery.state === 'unknown') &&
      !(
        followedPublish?.delivery &&
        followedPublish.delivery.siteRelease === view.live.release &&
        followedPublish.delivery.state === view.live.delivery.state
      ) ? (
        <LiveDeliveryNote
          site={site}
          delivery={view.live.delivery}
          generation={view.live.generation}
          finishing={Boolean(runningPublish)}
        />
      ) : null}

      {cleared ? (
        <Alert variant="info" className="mb-4" role="status" data-testid="selection-cleared">
          <Info aria-hidden="true" />
          <AlertDescription>
            <p>
              <strong>Preview updated.</strong> Your previous selection was cleared — review the pages and select them
              again.{' '}
              <button type="button" className={textButton} onClick={() => setCleared(false)}>
                Dismiss
              </button>
            </p>
          </AlertDescription>
        </Alert>
      ) : null}

      {/* §4: the progress of a fetch is card 1; its result is one banner here. */}
      <TakeOutcome path={path} pages={view?.pages ?? []} onFetchAgain={startPreview} />
    </>
  );
}

/** The last preview update failed: why, and that the preview and live are unchanged. */
export function AttemptFailed({
  view,
  runningPreview,
  followedPreview,
  ops,
}: {
  view: SitePath['view'];
  runningPreview: Job | null;
  followedPreview: Job | null;
  ops: SitePath['ops'];
}) {
  const attempt = view?.lastAttempt ?? null;
  const attemptFailed = attempt && (attempt.outcome === 'failed' || attempt.outcome === 'cancelled') && !runningPreview;
  return (
    <>
      {attemptFailed && attempt ? (
        <Alert variant="warning" className="mb-4" role="alert" data-testid="attempt-failed">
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
              {view?.preview
                ? `The preview and live are unchanged: the older preview prepared ${whenPrepared(view.preview.at)} stays.`
                : 'The preview and live are unchanged.'}
            </p>
            {followedPreview && followedPreview.state !== 'running' && followedPreview.state !== 'succeeded' ? (
              <PreviewProgress job={followedPreview} jobs={ops.jobs} />
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}
