// The closed cards at the end of Pages: recent activity of this admin process and technical details.
import type { Job, SiteView } from '../../api/types';
import { JobRow } from '../../components/job-row';
import { ACTIVITY_TAB, siteHash } from '../../routes';
import { useDisclosure } from '../shared';
import type { SitePath } from '../path/use-site-path';
import { link } from './links';
import { TechnicalDetails } from './TechnicalDetails';

import { Card } from '@/components/ui/card';

export function PagesActivity({
  site,
  view,
  ops,
  settle,
  snapshotSources,
}: {
  site: SiteView;
  view: SitePath['view'];
  ops: SitePath['ops'];
  settle: (job: Job) => Job;
  snapshotSources: SiteView['sources'];
}) {
  const [activityOpen, setActivityOpen] = useDisclosure('publish:activity');
  const [technicalOpen, setTechnicalOpen] = useDisclosure('publish:technical');
  return (
    <>
      <Card className="mt-4 gap-0 py-0">
        <details
          className="group"
          data-testid="recent-activity"
          open={activityOpen}
          onToggle={(e) => setActivityOpen(e.currentTarget.open)}
        >
          <summary className="cursor-pointer px-5 py-4 font-semibold">Recent activity</summary>
          <div className="grid gap-2 px-5 pb-5">
            <p className="text-muted-foreground text-xs" data-testid="operations-note">
              This log is kept in memory by this admin process: it is lost when the admin restarts, and another admin
              process does not show it. The preview and live are never lost with it.{' '}
              {snapshotSources.length ? 'Only a sync can be cancelled; a' : 'A'} preview or a publication runs to its
              commit point or fails before it. All operations:{' '}
              <a className={link} href={siteHash(site.id, 'history', ACTIVITY_TAB)}>
                Activity
              </a>
              .
            </p>
            <div className="grid gap-2" data-testid="operations">
              {ops.jobs.length === 0 ? (
                <p className="text-muted-foreground text-sm">No operations in this admin session.</p>
              ) : null}
              {ops.jobs.slice(0, 10).map((job) => (
                <JobRow
                  key={job.id}
                  job={settle(job)}
                  jobs={ops.jobs}
                  onCancel={(j) => void ops.cancel(j)}
                  testId={`job-${job.kind}`}
                />
              ))}
            </div>
          </div>
        </details>
      </Card>

      <Card className="mt-4 gap-0 py-0">
        <details
          data-testid="technical-details"
          open={technicalOpen}
          onToggle={(e) => setTechnicalOpen(e.currentTarget.open)}
        >
          <summary className="cursor-pointer px-5 py-4 font-semibold">Technical details</summary>
          <div className="px-5 pb-5">
            <TechnicalDetails view={view} site={site} />
          </div>
        </details>
      </Card>
    </>
  );
}
