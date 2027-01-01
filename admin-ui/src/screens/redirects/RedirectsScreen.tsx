// Redirects: the old addresses of a site that lead to its pages. The rows are edited in a table in a content source;
// this screen reads them. From top to bottom: how many rows live and the preview have and which tables they come from,
// what one address answers, what the check of the source found, and the rows themselves. Each part reads for itself.
import { useCallback, useEffect, useState } from 'react';

import type { RowsView } from '../../api/redirects-types';
import type { SiteView } from '../../api/types';
import { useCore } from '../live-change/use-live-change';
import { useWhenPagesChange } from '../media/use-no-page';
import { GuideLink, NoRelease, NoTables } from './NoTables';
import { Problems } from './Problems';
import { RowsPanel } from './RowsPanel';
import { TryAddress } from './TryAddress';
import { type CheckPage, useCheck, useCounts, useRows } from './use-redirects';
import { type Counts, headText, rowsIn, tableName } from './words';

import { PageHeader } from '@/components/page-header';
import { textButtonClass } from '@/lib/classes';

/** The list follows the search field when nobody has typed for this long. */
const TYPING_MS = 500;

function useSearch(): { typed: string; find: string; setTyped: (text: string) => void } {
  const [typed, setTyped] = useState('');
  const [find, setFind] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setFind(typed), typed === '' ? 0 : TYPING_MS);
    return () => window.clearTimeout(timer);
  }, [typed]);
  return { typed, find, setTyped };
}

/** Preview, unless the site is known to have only live. */
const viewOf = (chosen: RowsView | null, { heads }: Counts): RowsView =>
  chosen ?? (heads !== null && heads.preview === null && heads.live !== null ? 'live' : 'preview');

function Head({ counts, check, onAgain }: { counts: Counts; check: CheckPage | null; onAgain: () => void }) {
  const tables = check?.told?.tables ?? [];
  return (
    <div className="grid gap-1">
      <p className="max-w-prose text-sm" role="status" data-testid="redirects-head">
        {headText(counts)}
      </p>
      {tables.length === 0 ? null : (
        <p className="text-muted-foreground text-sm" data-testid="redirects-tables">
          {tables.length === 1 ? 'Table: ' : 'Tables: '}
          {tables.map(tableName).join(' · ')}
        </p>
      )}
      <p className="text-xs">
        <button type="button" className={textButtonClass} onClick={onAgain} data-testid="redirects-read">
          Read again
        </button>
      </p>
    </div>
  );
}

/** What stands in place of the panels once it is known; null: the panels. */
function insteadOf(counts: Counts, check: CheckPage | null): 'no-release' | 'no-table' | null {
  if (check === null) return null;
  if (check.told === null) return 'no-release';
  const { heads } = counts;
  if (check.told.configured || heads === null) return null;
  const isEmpty = (place: 'live' | 'preview') => heads[place] === null || rowsIn(counts[place]) === 0;
  return isEmpty('live') && isEmpty('preview') ? 'no-table' : null;
}

const DESCRIPTION = 'Old addresses that lead to a page of this site. The rows are edited in the table in the source.';

export function RedirectsScreen({ site }: { site: SiteView }) {
  const core = useCore();
  const [version, setVersion] = useState(0);
  const again = useCallback(() => setVersion((now) => now + 1), []);
  useWhenPagesChange(site.id, again);
  const [chosen, setChosen] = useState<RowsView | null>(null);
  const { typed, find, setTyped } = useSearch();
  const counts = useCounts(core, site.id, version);
  const check = useCheck(core, site.id, version);
  const query = { view: viewOf(chosen, counts), find };
  const rows = useRows(core, site.id, query, version);
  const instead = insteadOf(counts, check.first);
  return (
    <>
      <PageHeader title="Redirects" description={DESCRIPTION} actions={<GuideLink>Guide</GuideLink>} />
      <div className="grid gap-6">
        {instead === 'no-release' ? <NoRelease /> : null}
        {instead === 'no-table' ? <NoTables /> : null}
        {instead === null ? (
          <>
            <Head counts={counts} check={check.first} onAgain={again} />
            <TryAddress core={core} site={site.id} />
            <Problems check={check} />
            <RowsPanel
              query={query}
              typed={typed}
              counts={counts}
              rows={rows}
              onType={setTyped}
              onView={setChosen}
              onClear={() => setTyped('')}
            />
          </>
        ) : null}
      </div>
    </>
  );
}
