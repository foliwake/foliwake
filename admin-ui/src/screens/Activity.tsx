// History › Activity: what runs and ran on the site, in two lists. "In this admin":
// the jobs this admin process runs (sync, preview, publish; kept in memory, lost on restart). "All
// recorded operations": what core records in the site's state database (core_operations) — also
// operations started by the CLI, a code deploy, Release and Roll back — with their stage and steps.
import { CircleAlert, RefreshCw } from 'lucide-react';

import type { SiteView } from '../api/types';
import { CoreOperationRow } from '../components/core-operation-row';
import { JobRow } from '../components/job-row';
import { PageHeader } from '../components/page-header';
import { useCoreOperations } from '../core-operations';
import { useOperations } from '../operations';
import { HistoryTabs } from './history/HistoryTabs';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

export function ActivityScreen({ site }: { site: SiteView }) {
  const ops = useOperations(site.id);
  const recorded = useCoreOperations(site.id);
  return (
    <>
      <PageHeader
        title="History"
        description="What runs and ran on this site: fetching content, preview updates, publications, code deploys and releases."
        actions={
          <Button type="button" variant="outline" onClick={() => void Promise.all([ops.refresh(), recorded.reload()])}>
            <RefreshCw aria-hidden="true" />
            Reload
          </Button>
        }
      />
      <HistoryTabs siteId={site.id} activity />
      <section className="grid gap-2" aria-labelledby="activity-admin-title">
        <h2 id="activity-admin-title">In this admin</h2>
        <p className="text-muted-foreground text-xs">Kept in memory by this admin process: lost when the admin restarts.</p>
        {ops.error ? (
          <Alert variant="destructive" role="alert">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>{ops.error}</AlertDescription>
          </Alert>
        ) : null}
        <div className="grid gap-2" data-testid="activity-list">
          {ops.jobs.length === 0 ? <p className="text-muted-foreground text-sm">No operations in this admin session.</p> : null}
          {ops.jobs.map((job) => (
            <JobRow key={job.id} job={job} jobs={ops.jobs} onCancel={(j) => void ops.cancel(j)} testId={`activity-${job.kind}`} />
          ))}
        </div>
      </section>
      <section className="mt-8 grid gap-2" aria-labelledby="activity-recorded-title">
        <h2 id="activity-recorded-title">All recorded operations</h2>
        <p className="text-muted-foreground text-xs">
          From the site’s state database: also operations started with the <code>foliwake</code> command, code deploys, releases and roll backs.
        </p>
        {recorded.error ? (
          <Alert variant="destructive" role="alert" data-testid="recorded-error">
            <CircleAlert aria-hidden="true" />
            <AlertDescription>The recorded operations could not be read: {recorded.error}</AlertDescription>
          </Alert>
        ) : null}
        <div className="grid gap-2" data-testid="recorded-list">
          {recorded.operations === null && !recorded.error ? <p className="text-muted-foreground text-sm">Reading…</p> : null}
          {recorded.operations?.length === 0 ? <p className="text-muted-foreground text-sm">No operation is recorded for this site.</p> : null}
          {recorded.operations?.map((operation) => (
            <CoreOperationRow key={operation.id} operation={operation} testId={`recorded-${operation.kind}`} />
          ))}
        </div>
      </section>
    </>
  );
}
