// A publication that did not come to its end, inside the publication's result (PublishResult.tsx): live, with a
// cache update nobody acknowledged; or sent, with an answer that never came. Both are finished from here.
import { CircleCheck, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import type { Job, ReleasePage } from '../../api/types';
import { RecoverAction } from '../../recovery/RecoverAction';
import { mayRetry } from '../../recovery/outcome';
import { CACHE, commitOfJob } from '../../recovery/target';
import { useRecovery } from '../../recovery/use-recovery';
import { plural } from '../shared';
import { DeliveryTroubleshooting } from './delivery';

import { Alert, AlertDescription } from '@/components/ui/alert';

interface UnfinishedProps {
  job: Job;
  dismiss: ReactNode;
  onSettled: () => void;
}

export function CacheNotUpdated({
  job,
  pages,
  release,
  openLive,
  dismiss,
  onSettled,
}: UnfinishedProps & { pages: ReleasePage[]; release: string; openLive: ReactNode }) {
  const reason = job.delivery?.reason;
  return (
    <>
      <p>
        <strong>{plural(pages.length, 'page')} published.</strong> {openLive} {dismiss}
      </p>
      <p data-testid="refresh-pending">
        Cache update not confirmed yet. Live is {release} and stays published (nothing is rolled back); visitors may
        still see the previous version until the update is finished.
      </p>
      <RecoverAction siteId={job.site} target={CACHE} onSettled={onSettled} announces={false} />
      <DeliveryTroubleshooting>
        {reason ? (
          <p className="font-mono text-xs break-words" data-testid="refresh-reason">
            Reason: {reason}
          </p>
        ) : null}
        <p className="font-mono text-xs break-words">{job.message}</p>
      </DeliveryTroubleshooting>
    </>
  );
}

/** The title goes once the recovery knows better: its result stands there instead. */
export function CommitNotKnown({ job, dismiss, onSettled, attrs }: UnfinishedProps & { attrs: object }) {
  const target = commitOfJob(job);
  const { mine } = useRecovery(job.site, target);
  const isKnown = mine.step === 'ended' && !mayRetry(mine.outcome);
  return (
    <Alert variant={isKnown ? 'info' : 'warning'} className="mb-4" role="status" {...attrs}>
      {isKnown ? <CircleCheck aria-hidden="true" /> : <TriangleAlert aria-hidden="true" />}
      <AlertDescription>
        {isKnown ? null : (
          <p>
            <strong>Not known yet whether live changed.</strong> The storage did not answer in time.
          </p>
        )}
        <RecoverAction siteId={job.site} target={target} onSettled={onSettled} announces={false} />
        {dismiss}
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
