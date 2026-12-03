// The preview job of a setup: followed once a second while it runs, then the draft and the release are read
// again. A job the admin no longer knows (it restarted) is never shown as running.
import { useCallback, useEffect, useState, type MutableRefObject } from 'react';

import { useApp } from '../../app-context';
import { ApiError } from '../../api/client';
import type { DraftView, Job, ReleaseView } from '../../api/types';

export function useSetupJob(draftRef: MutableRefObject<DraftView | null>, keep: (d: DraftView | null) => void) {
  const { api } = useApp();
  const [job, setJob] = useState<Job | null>(null);
  // Following the preview job: `lost` = the admin no longer knows it (restarted; its outcome is unknown),
  // `unreachable` = the admin did not answer the last poll (never shown as still running).
  const [follow, setFollow] = useState<{ state: 'lost' | 'unreachable'; jobId: string } | null>(null);
  const [release, setRelease] = useState<ReleaseView | null>(null);

  const loadRelease = useCallback(
    async (siteId: string) => {
      try {
        setRelease(await api.release(siteId));
      } catch {
        setRelease(null);
      }
    },
    [api],
  );

  // A running preview job: follow it once a second, then re-read the draft and the release. A job the
  // admin no longer knows (404: it restarted) is never shown as running: the durable draft and the
  // release say what is known. An unanswered poll shows that the admin is not answering, and retries.
  const jobRunning = job?.state === 'running';
  useEffect(() => {
    if (!jobRunning || !job) return undefined;
    const reconcile = (site: string) => {
      const d = draftRef.current;
      if (d) api.draft(d.id).then(keep, () => {});
      void loadRelease(site);
    };
    const timer = window.setInterval(() => {
      api.operation(job.site, job.id).then(
        (next) => {
          setFollow(null);
          setJob(next);
          if (next.state !== 'running') reconcile(next.site);
        },
        (error) => {
          if (error instanceof ApiError && error.status === 404) {
            setJob(null);
            setFollow({ state: 'lost', jobId: job.id });
            reconcile(job.site);
          } else {
            setFollow({ state: 'unreachable', jobId: job.id });
          }
        },
      );
    }, 1000);
    return () => window.clearInterval(timer);
  }, [api, job, jobRunning, keep, loadRelease]);
  return { job, setJob, follow, setFollow, release, loadRelease, jobRunning };
}
