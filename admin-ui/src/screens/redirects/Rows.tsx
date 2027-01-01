// The rows of the preview or of live, or what differs between them: old address, new address, status, and the table and
// row a person edits. A folder rule opens to what it reaches. Below 768 px each row is a block of its own.
import type { RedirectChange, RedirectRow, RowsView } from '../../api/redirects-types';
import { CoverageDetails } from './Coverage';
import type { AnyRow } from './use-redirects';
import { coverageTitle, placeText, statusText } from './words';

import { Badge } from '@/components/ui/badge';
import { codeClass, dataTableClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const ADDRESS = cn(codeClass, 'bg-transparent px-0 text-[0.8125rem]');
/** Below 768 px the new address and the status share one line under the old address. */
const INLINE = 'max-md:inline!';
const PHONE_ONLY = 'text-muted-foreground md:hidden';

function Target({ row }: { row: RedirectRow }) {
  if (row.destination === null) return <span className="text-muted-foreground">Gone</span>;
  return <code className={ADDRESS}>{row.destination}</code>;
}

function Source({ row }: { row: RedirectRow }) {
  const isFolder = row.pattern !== undefined;
  return (
    <div className="grid justify-items-start gap-1">
      <code className={cn(ADDRESS, 'font-medium')}>{row.pattern ?? row.source}</code>
      {isFolder ? <Badge variant="neutral">Folder rule</Badge> : null}
      {row.exactOnly ? <span className="text-muted-foreground text-xs">This spelling only</span> : null}
      {row.coverage ? (
        <CoverageDetails coverage={row.coverage} title={coverageTitle(row, row.coverage)} withCount={false} />
      ) : null}
    </div>
  );
}

function Cells({ row, was }: { row: RedirectRow; was?: RedirectRow | undefined }) {
  return (
    <>
      <td className="align-top!">
        <Source row={row} />
      </td>
      <td className={cn('align-top!', INLINE)}>
        <span className={PHONE_ONLY} aria-hidden="true">
          →{' '}
        </span>
        <Target row={row} />
        {was ? (
          <div className="text-muted-foreground text-xs">
            was <Target row={was} /> ({statusText(was.status)})
          </div>
        ) : null}
      </td>
      <td className={cn('align-top! md:whitespace-nowrap', INLINE)}>
        <span className={PHONE_ONLY} aria-hidden="true">
          {' · '}
        </span>
        {statusText(row.status)}
      </td>
      <td className="text-muted-foreground align-top! text-xs wrap-anywhere">{placeText(row.at)}</td>
    </>
  );
}

const CHANGES: Record<RedirectChange['change'], string> = { added: 'Added', replaced: 'Replaced', removed: 'Removed' };

function ChangeRow({ change }: { change: RedirectChange }) {
  const row = change.after ?? change.before;
  return (
    <tr data-testid="redirect-row" data-change={change.change}>
      <td className="align-top! md:w-28">
        <Badge variant={change.change === 'removed' ? 'neutral' : 'changed'}>{CHANGES[change.change]}</Badge>
      </td>
      {row ? <Cells row={row} was={change.change === 'replaced' ? change.before : undefined} /> : null}
    </tr>
  );
}

const isChange = (row: AnyRow): row is RedirectChange => 'change' in row;

const keyOf = (row: AnyRow, index: number): string =>
  isChange(row) ? `${index}` : `${row.pattern ?? ''} ${row.source}`;

interface RowsTableProps {
  view: RowsView;
  rows: readonly AnyRow[];
  /** The rows are asked for again, and these may be of the question before. */
  isBusy: boolean;
}

export function RowsTable({ view, rows, isBusy }: RowsTableProps) {
  return (
    <div className="bg-card overflow-hidden rounded-xl border" aria-busy={isBusy}>
      <table className={cn(dataTableClass, 'max-md:[&_tr]:px-3')}>
        <thead>
          <tr>
            {view === 'changes' ? <th scope="col">Change</th> : null}
            <th scope="col">Old address</th>
            <th scope="col">New address</th>
            <th scope="col">Status</th>
            <th scope="col">Table</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) =>
            isChange(row) ? (
              <ChangeRow key={keyOf(row, index)} change={row} />
            ) : (
              <tr key={keyOf(row, index)} data-testid="redirect-row">
                <Cells row={row} />
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}
