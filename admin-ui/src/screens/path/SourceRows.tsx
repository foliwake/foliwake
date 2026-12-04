// Card 1's rows when the strip shows several sources: one per source with
// its icon, its name (a link to it on Sources) and its own state. A source that answered unreachable or
// refused access carries `role="alert"` on its state: it replaces the card's separate alert line for
// that source (PathStrip leaves those lines out), so the problem is said once. One source: no rows.
// Disabled sources are not fetched: one line names them under the rows.
import type { SiteView } from '../../api/types';
import { siteHash } from '../../routes';
import { DisabledSourcesNote } from '../sources/disabled-note';
import { plainReason } from '../sources/source-status';
import type { SourceRow, SourceRowState } from './path-state';

export { plainReason };

import { iconForSource } from '@/components/icons';
import { linkClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const STATE_CLASS: Record<SourceRowState, string> = {
  pending: '',
  none: 'text-muted-foreground',
  checking: 'text-muted-foreground',
  busy: 'text-muted-foreground',
  unsupported: 'text-muted-foreground',
  unreachable: 'text-warning',
  access: 'text-destructive',
};

/** «unreachable: timeout», «access lost (SOURCE_FORBIDDEN)», or the state alone. */
function stateText(row: SourceRow): string {
  if (!row.detail) return row.text;
  return row.state === 'access' ? `${row.text} (${row.detail})` : `${row.text}: ${plainReason(row.detail)}`;
}

function RowState({ row }: { row: SourceRow }) {
  return (
    <span
      role={row.alert ? 'alert' : undefined}
      className={cn('ml-auto', STATE_CLASS[row.state])}
      data-testid="source-row-state"
    >
      {stateText(row)}
    </span>
  );
}

const ROW_CLASS = 'flex min-w-0 flex-wrap items-center gap-x-2 text-xs';
const LINK_CLASS = cn(linkClass, 'flex min-h-6 min-w-0 items-center gap-1.5');

function SourceRowItem({ siteId, row }: { siteId: string; row: SourceRow }) {
  const Icon = iconForSource(row);
  return (
    <li className={ROW_CLASS} data-testid="source-row" data-source={row.id} data-state={row.state}>
      <a className={LINK_CLASS} href={siteHash(siteId, 'sources', row.id)}>
        <Icon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{row.name}</span>
      </a>
      <RowState row={row} />
    </li>
  );
}

/** The rows (none when the strip shows one source), then the disabled sources the fetch skips. */
export function SourceRows({
  site,
  rows,
}: {
  site: Pick<SiteView, 'id' | 'sources'>;
  rows: readonly SourceRow[] | null;
}) {
  return (
    <>
      {rows ? (
        <ul aria-label="Sources" className="grid min-w-0 gap-0.5" data-testid="source-rows">
          {rows.map((row) => (
            <SourceRowItem key={row.id} siteId={site.id} row={row} />
          ))}
        </ul>
      ) : null}
      <DisabledSourcesNote siteId={site.id} sources={site.sources} />
    </>
  );
}
