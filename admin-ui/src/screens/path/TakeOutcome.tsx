// The result of the last finished «Take into preview» (design 2026-11-13 §4): one banner under the
// strip — the exact numbers (TakeResult), or the job's steps when it reported no structured result.
// The progress itself is card 1 of the strip.
import type { ReleasePage } from '../../api/types';
import { PreviewProgress } from './PreviewProgress';
import { TakeResult } from './TakeResult';
import type { SitePath } from './use-site-path';

export interface TakeOutcomeProps {
  path: SitePath;
  pages: readonly ReleasePage[];
  /** «Fetch again» of a result with deferred files. */
  onFetchAgain: () => void;
}

export function TakeOutcome({ path, pages, onFetchAgain }: TakeOutcomeProps) {
  const { resultJob, expected, mine, dismiss } = path.take;
  if (!resultJob || resultJob.state !== 'succeeded') return null;
  if (!resultJob.result?.changes) return <PreviewProgress job={resultJob} jobs={path.ops.jobs} />;
  const busy = Boolean(path.runningPreview) || Boolean(path.runningPublish);
  return (
    <TakeResult
      job={resultJob}
      expected={expected}
      pages={pages}
      focus={mine}
      busy={busy}
      onDismiss={dismiss}
      onFetchAgain={onFetchAgain}
    />
  );
}
