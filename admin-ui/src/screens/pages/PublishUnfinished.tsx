// What Pages started and nobody saw the end of: a publication that is live with a cache update nobody
// acknowledged; or one, or a preview update, that was sent with an answer that never came. Finished from here.
import { CircleCheck, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';

import type { Job, ReleasePage } from '../../api/types';
import { commitUnknownText } from '../../publication-state';
import { RecoverAction } from '../../recovery/RecoverAction';
import { isSettled } from '../../recovery/outcome';
import { cacheOf, commitOfJob } from '../../recovery/target';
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
  const { siteRelease, generation } = job.delivery ?? {};
  return (
    <>
      <p>
        <strong>{plural(pages.length, 'page')} published.</strong> {openLive} {dismiss}
      </p>
      <p data-testid="refresh-pending">
        Cache update not confirmed yet. Live is {release} and stays published (nothing is rolled back); visitors may
        still see the previous version until the update is finished.
      </p>
      {siteRelease && typeof generation === 'number' ? (
        <RecoverAction
          siteId={job.site}
          target={cacheOf({ release: siteRelease, generation })}
          onSettled={onSettled}
          announces={false}
        />
      ) : null}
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

/** The title goes once it is known what came of it: the result stands there instead. */
export function CommitNotKnown({ job, dismiss, onSettled, attrs }: UnfinishedProps & { attrs: object }) {
  const target = commitOfJob(job);
  const { mine } = useRecovery(job.site, target);
  const isKnown = mine.step === 'ended' && isSettled(mine.outcome);
  const title = (
    <p>
      <strong>{commitUnknownText(job.kind)}</strong> The storage did not answer in time.
    </p>
  );
  return (
    <Alert variant={isKnown ? 'info' : 'warning'} className="mb-4" role="status" {...attrs}>
      {isKnown ? <CircleCheck aria-hidden="true" /> : <TriangleAlert aria-hidden="true" />}
      <AlertDescription>
        <RecoverAction siteId={job.site} target={target} title={title} onSettled={onSettled} announces={false} />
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
