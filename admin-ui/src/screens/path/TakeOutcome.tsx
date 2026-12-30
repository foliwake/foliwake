// The result of the last finished «Update preview» (design 2026-11-13 §4): one banner under the
// strip — the exact numbers (TakeResult), or the job's steps and what it warns of when the preview could not be
// compared with the one before.
// The progress itself is card 1 of the strip.
import { TriangleAlert } from 'lucide-react';

import type { Job, ReleasePage } from '../../api/types';
import { JobWarnings } from './JobWarnings';
import { PreviewProgress } from './PreviewProgress';
import { TakeResult } from './TakeResult';
import type { SitePath } from './use-site-path';

import { Alert, AlertDescription } from '@/components/ui/alert';

export interface TakeOutcomeProps {
  path: SitePath;
  pages: readonly ReleasePage[];
  /** «Update preview again» of a result with deferred files. */
  onFetchAgain: () => void;
  /** The new preview cleared the selection made in the previous one. */
  cleared?: boolean;
}

function NotCompared({ job, jobs }: { job: Job; jobs: readonly Job[] }) {
  const warnings = job.result?.warnings ?? [];
  return (
    <>
      <PreviewProgress job={job} jobs={jobs} />
      {warnings.length > 0 ? (
        <Alert variant="warning" className="mb-4" role="status">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>
            <JobWarnings warnings={warnings} />
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

export function TakeOutcome({ path, pages, onFetchAgain, cleared = false }: TakeOutcomeProps) {
  const { resultJob, expected, mine, dismiss } = path.take;
  if (!resultJob || resultJob.state !== 'succeeded') return null;
  if (!resultJob.result?.changes) return <NotCompared job={resultJob} jobs={path.ops.jobs} />;
  const busy = Boolean(path.runningPreview) || Boolean(path.runningPublish);
  return (
    <TakeResult
      job={resultJob}
      expected={expected}
      pages={pages}
      focus={mine}
      busy={busy}
      cleared={cleared}
      onDismiss={dismiss}
      onFetchAgain={onFetchAgain}
    />
  );
}
