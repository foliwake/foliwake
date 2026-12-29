// The list of the catalog or of the trash, how much of it is shown, and what a screen reader hears of it.
import type { MediaList } from '../../api/media-types';
import { plural } from '../shared';
import { ItemList } from './ItemList';
import { LoadingPictures, MediaFailed, NothingFits, emptyText } from './MediaStates';
import type { MediaView } from './MediaToolbar';
import { nounOf } from './file-kind';
import type { Failure } from './use-answer';
import type { MediaFilter } from './use-media';

import { Button } from '@/components/ui/button';
import { textButtonClass } from '@/lib/classes';

interface ResultsProps {
  site: string;
  /** Null while there is none for the catalog, or the trash, that is asked for. */
  list: MediaList | null;
  /** The filter the list answers; null while another one is asked for, which the list says nothing of. */
  answers: MediaFilter | null;
  failure: Failure | null;
  view: MediaView;
  isLoading: boolean;
  onMore: () => void;
  onClear: () => void;
  onRetry: () => void;
}

function countText({ items, total }: MediaList): string {
  const all = plural(total, nounOf(items));
  return items.length === total ? all : `${items.length} of ${all}`;
}

export function Results({ site, list, answers, failure, view, isLoading, onMore, onClear, onRetry }: ResultsProps) {
  if (list === null) return failure ? <MediaFailed failure={failure} onRetry={onRetry} /> : <LoadingPictures />;
  if (list.total === 0) {
    if (answers !== null) return <NothingFits filter={answers} onClear={onClear} />;
    return isLoading ? <p className="text-muted-foreground text-sm">Looking for pictures…</p> : null;
  }
  return (
    <div className="grid gap-3" aria-busy={isLoading} data-testid="media-results">
      <ItemList view={view} site={site} items={list.items} />
      <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-3 text-sm">
        <span>{countText(list)}</span>
        {list.cursor ? (
          <Button type="button" variant="outline" disabled={isLoading} onClick={onMore}>
            {isLoading ? 'Loading…' : 'Show more'}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** Pictures on the screen that may be out of date, because reading them again failed. */
export function StaleNote({ failure, onRetry }: { failure: Failure; onRetry: () => void }) {
  return (
    <p role="alert" className="text-warning text-sm" data-testid="media-stale">
      The list could not be read again: {failure.message}{' '}
      <button type="button" className={textButtonClass} onClick={onRetry}>
        Try again
      </button>
    </p>
  );
}

/** What a screen reader hears of the results. */
export function saidOf(list: MediaList | null, answered: MediaFilter | null): string {
  if (list === null) return '';
  return list.total === 0 && answered ? emptyText(answered) : countText(list);
}
