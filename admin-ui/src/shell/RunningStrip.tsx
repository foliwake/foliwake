// "Running: …" in the header: the site's operations that run now. It follows
// the site's jobs itself (useOperations: one read on mount, then polling only while a job runs), so a job
// started on Pages and finished after leaving Pages is not shown as running. Links to History › Activity.
import { Spinner } from '../components/spinner';
import { KIND, useOperations } from '../operations';
import { ACTIVITY_TAB, siteHash } from '../routes';

function SiteRunning({ siteId }: { siteId: string }) {
  const { jobs } = useOperations(siteId);
  const running = jobs.filter((j) => j.state === 'running');
  if (running.length === 0) return null;
  const what = running.map((j) => `${KIND[j.kind]}${j.stage ? ` (${j.stage})` : ''}`).join(', ');
  return (
    <a
      href={siteHash(siteId, 'history', ACTIVITY_TAB)}
      className="bg-accent text-accent-foreground hover:bg-accent/80 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium"
      data-testid="running-strip"
    >
      <Spinner className="size-3.5" />
      <span className="truncate">Running: {what}</span>
    </a>
  );
}

export function RunningStrip({ siteId }: { siteId: string | null }) {
  return siteId ? <SiteRunning key={siteId} siteId={siteId} /> : null;
}
