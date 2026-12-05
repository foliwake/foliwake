// The two tabs of History: Versions (the published versions) and Activity (the site's operations). Each
// tab is a link with its own address, so Back, a new browser tab and a shared link all work.
import { ACTIVITY_TAB, siteHash } from '../../routes';

import { cn } from '@/lib/utils';

const tabClass = cn(
  'inline-flex min-h-11 items-center border-b-2 border-transparent px-1 font-medium text-muted-foreground',
  'hover:text-foreground aria-[current=page]:border-primary aria-[current=page]:text-foreground',
  'aria-[current=page]:font-semibold focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px]',
);

export function HistoryTabs({ siteId, activity }: { siteId: string; activity: boolean }) {
  return (
    <nav aria-label="History" className="mb-6 flex gap-6 border-b" data-testid="history-tabs">
      <a className={tabClass} href={siteHash(siteId, 'history')} aria-current={activity ? undefined : 'page'}>
        Versions
      </a>
      <a
        className={tabClass}
        href={siteHash(siteId, 'history', ACTIVITY_TAB)}
        aria-current={activity ? 'page' : undefined}
      >
        Activity
      </a>
    </nav>
  );
}
