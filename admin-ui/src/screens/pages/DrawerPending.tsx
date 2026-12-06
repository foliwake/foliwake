// The page drawer's «In the source» section (moved out of PageDrawer.tsx): the page's file changed in the
// source after this preview, and the «Update preview» that takes it in.
import type { PendingChange, SiteView } from '../../api/types';
import { pendingText } from './row-texts';

import { ICON } from '@/components/icons';
import { SourceIcon } from '@/components/source-icon';
import { Button } from '@/components/ui/button';
import { monoClass } from '@/lib/classes';

/** «In the source»: the page's file changed in the source after this preview, and the update that takes it in. */
export function PendingSection({
  id,
  pending,
  source,
  short,
  long,
  disabled,
  onTake,
}: {
  id: string;
  pending: PendingChange;
  source: SiteView['sources'][number] | null;
  short: string;
  long: string;
  disabled: boolean;
  onTake?: (() => void) | undefined;
}) {
  return (
    <section aria-labelledby={id} data-testid="drawer-pending">
      <h3 id={id} className="flex items-center gap-2">
        {source ? <SourceIcon source={source} className="text-muted-foreground size-5" /> : null}
        In the source
      </h3>
      <p>
        {pending.kind === 'removed'
          ? `The file of this page was removed in ${long}`
          : `${long} has a version newer than the preview`}
        : <span className={monoClass}>{pending.path}</span>
        {' · '}
        {pendingText(pending, short).split(' · ').slice(1).join(' · ') || 'time unknown'}.
      </p>
      {onTake ? (
        <Button type="button" variant="outline" size="sm" className="w-fit" disabled={disabled} onClick={onTake}>
          <ICON.take aria-hidden="true" />
          Update preview
        </Button>
      ) : null}
    </section>
  );
}
