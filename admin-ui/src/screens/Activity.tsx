// History › Activity: one list, by day, of what ran on the site (activity/activity-rows.ts): the operations
// core records (also those started with the `foliwake` command, code deploys and changes to live) and the
// jobs of this admin (fetching sources, preview updates, publications). A row that made a version links to
// it; a failure is said once, with what, where and the fix.
import { CircleAlert } from 'lucide-react';

import type { SiteView } from '../api/types';
import { PageHeader } from '../components/page-header';
import { useCoreOperations } from '../core-operations';
import { useOperations } from '../operations';
import { ActivityList } from './activity/ActivityList';
import { OldOperations } from './activity/old-operations/OldOperations';
import { type ActivityRow, activityDays, jobRow, operationRow } from './activity/activity-rows';
import { HistoryTabs } from './history/HistoryTabs';
import { zoneLabel } from './history/version-text';

import { Alert, AlertDescription } from '@/components/ui/alert';

const recordedText = (error: string) => `The recorded operations could not be read: ${error}`;

function ReadError({ testId, children }: { testId: string; children: string }) {
  return (
    <Alert variant="destructive" role="alert" data-testid={testId}>
      <CircleAlert aria-hidden="true" />
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

export function ActivityScreen({ site }: { site: SiteView }) {
  const ops = useOperations(site.id);
  const recorded = useCoreOperations(site.id);
  const sourceName = (id: string) => site.sources.find((s) => s.id === id)?.displayName ?? id;
  const rows = [...(recorded.operations ?? []).map(operationRow), ...ops.jobs.map((job) => jobRow(job, sourceName))];
  const cancel = (row: ActivityRow) => {
    const job = ops.jobs.find((j) => j.id === row.id);
    if (job) void ops.cancel(job);
  };
  const reading = recorded.operations === null && !recorded.error;
  return (
    <>
      <PageHeader
        title="History"
        actions={<span className="text-muted-foreground text-[0.8125rem]">{zoneLabel()}</span>}
      />
      <HistoryTabs siteId={site.id} activity />
      <OldOperations siteId={site.id} onRemoved={() => void recorded.reload()}>
        {ops.error ? <ReadError testId="jobs-error">{ops.error}</ReadError> : null}
        {recorded.error ? <ReadError testId="recorded-error">{recordedText(recorded.error)}</ReadError> : null}
        {reading ? <p className="text-muted-foreground">Reading…</p> : null}
        {!reading && rows.length === 0 ? (
          <p className="text-muted-foreground" data-testid="activity-empty">
            Nothing has run on this site yet.
          </p>
        ) : null}
        {rows.length > 0 ? (
          <ActivityList
            siteId={site.id}
            days={activityDays(rows)}
            onCancel={cancel}
            onSettled={() => void recorded.reload()}
          />
        ) : null}
      </OldOperations>
    </>
  );
}
