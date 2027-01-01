// Redirects: the old addresses of a site that lead to its pages. The rows are edited in a table in a content source;
// this screen reads them. From top to bottom: how many rows live and the preview have and which tables they come from,
// what one address answers, what the check of the source found, and the rows themselves.
import { useEffect, useState } from 'react';

import type { SiteView } from '../../api/types';
import { useCore } from '../live-change/use-live-change';
import { GuideLink, NoTables } from './NoTables';
import { Problems } from './Problems';
import { RowsPanel } from './RowsPanel';
import { TryAddress } from './TryAddress';
import { type Opening, type Redirects, type RowsQuery, useRedirects } from './use-redirects';
import { headText, tableName } from './words';

import { Note } from '@/components/note';
import { PageHeader } from '@/components/page-header';
import { textButtonClass } from '@/lib/classes';
import { when } from '@/lib/time';
import { cn } from '@/lib/utils';

const TYPING_MS = 300;

/** The search as it is typed, and as the list follows it a moment later. */
function useSearch(): { typed: string; find: string; setTyped: (text: string) => void } {
  const [typed, setTyped] = useState('');
  const [find, setFind] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setFind(typed), typed === '' ? 0 : TYPING_MS);
    return () => window.clearTimeout(timer);
  }, [typed]);
  return { typed, find, setTyped };
}

/** One button for every state, so that the keyboard stays on it while all is read again. */
function ReadAt({ opening, onAgain }: { opening: Redirects['opening']; onAgain: () => void }) {
  const { answer, failure } = opening;
  const isReading = answer === null && failure === null;
  return (
    <p className="text-muted-foreground text-xs" data-testid="redirects-read">
      {isReading ? 'Reading… ' : null}
      {answer === null ? null : `Read ${when(new Date(answer.at).toISOString())}. `}
      <button
        type="button"
        className={cn(textButtonClass, 'aria-disabled:cursor-default aria-disabled:opacity-50')}
        aria-disabled={isReading}
        onClick={isReading ? undefined : onAgain}
      >
        {failure === null ? 'Read again' : 'Try again'}
      </button>
    </p>
  );
}

function Tables({ redirects }: { redirects: Redirects }) {
  const tables = redirects.check.first?.told.tables ?? [];
  if (tables.length === 0) return null;
  return (
    <p className="text-muted-foreground text-sm" data-testid="redirects-tables">
      {tables.length === 1 ? 'Table: ' : 'Tables: '}
      {tables.map(tableName).join(' · ')}
    </p>
  );
}

function Summary({ opening, redirects }: { opening: Opening; redirects: Redirects }) {
  return (
    <div className="grid gap-1">
      <p className="max-w-prose text-sm" data-testid="redirects-head">
        {headText(opening.heads, opening.counts)}
      </p>
      <Tables redirects={redirects} />
    </div>
  );
}

const hasNoRelease = ({ heads }: Opening): boolean => heads.live === null && heads.preview === null;

/** Whether there is anything of redirects to show; null while the check that tells it is on its way. */
function hasTables({ opening, check }: Redirects): boolean | null {
  const told = opening.answer;
  if (told === null) return null;
  if ((told.counts.live ?? 0) > 0 || (told.counts.preview ?? 0) > 0) return true;
  if (hasNoRelease(told)) return false;
  if (check.first !== null) return check.first.told.configured;
  // A check that failed is shown with its reason, not as a site without tables.
  return check.failure === null ? null : true;
}

const DESCRIPTION = 'Old addresses that lead to a page of this site. The rows are edited in the table in the source.';

export function RedirectsScreen({ site }: { site: SiteView }) {
  const core = useCore();
  const [view, setView] = useState<RowsQuery['view']>('preview');
  const { typed, find, setTyped } = useSearch();
  const query = { view, find };
  const redirects = useRedirects(core, site.id, query);
  const { opening, channel, check, rows, again } = redirects;
  const shown = hasTables(redirects);
  return (
    <>
      <PageHeader title="Redirects" description={DESCRIPTION} actions={<GuideLink>Guide</GuideLink>} />
      <div className="grid gap-6">
        <div className="grid gap-2">
          {opening.answer && shown ? <Summary opening={opening.answer} redirects={redirects} /> : null}
          <ReadAt opening={opening} onAgain={again} />
        </div>
        {opening.failure === null ? null : (
          <Note title="The redirects could not be read." warning>
            {opening.failure.message}
          </Note>
        )}
        {shown === false ? <NoTables /> : null}
        {shown && opening.answer ? (
          <>
            <TryAddress core={core} site={site.id} />
            {channel === null ? null : <Problems channel={channel} check={check} />}
            <RowsPanel
              query={query}
              typed={typed}
              counts={opening.answer.counts}
              rows={rows}
              onType={setTyped}
              onView={setView}
              onClear={() => setTyped('')}
            />
          </>
        ) : null}
      </div>
    </>
  );
}
