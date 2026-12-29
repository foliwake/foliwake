// The files that stand on no page: what was looked at, the list, those that are new apart, and on demand what was not
// looked at. A list is shown only when both releases were read; else it is said why there is none.
import { MediaFailed, LoadingPictures, NothingFits } from './MediaStates';
import type { MediaView } from './MediaToolbar';
import { NoPageList } from './NoPageList';
import { NEW_DAYS, NOT_LOOKED_AT, cutText, foundText, isCut, noListText, noneText, sumText } from './no-page-words';
import type { Asked } from './use-answer';
import { type MediaFilter, isWhole } from './use-media';
import type { Reading } from './use-no-page';

import { EmptyState } from '@/components/empty-state';
import { ICON } from '@/components/icons';
import { Note } from '@/components/note';
import { textButtonClass } from '@/lib/classes';
import { when } from '@/lib/time';

const NO_LIST = 'No list:';
const CUT = 'This list is cut:';
const LOOKING = 'Looking through the pages of the site…';

/** Whether the selection has no file at all, so that nothing is said of pages. */
const isEmptySelection = ({ told }: Reading, files: number | null): boolean => told.total === 0 && files === 0;

function toldText({ told }: Reading, files: number | null, isAll: boolean): string {
  const why = noListText(told);
  if (why !== null) return `${NO_LIST} ${why}`;
  if (told.total === 0) return noneText(told, files, isAll);
  return isCut(told) ? `${foundText(told)} ${CUT} ${cutText(told)}` : foundText(told);
}

/** What a screen reader hears; a failure is an alert of its own. `files`: how many the selection has, if known. */
export function noPageSaid({ answer, failure }: Asked<Reading>, files: number | null, isAll: boolean): string {
  if (failure !== null) return '';
  if (answer === null) return LOOKING;
  return isEmptySelection(answer, files) ? 'No file fits.' : toldText(answer, files, isAll);
}

function NotLookedAt() {
  return (
    <details className="text-sm" data-testid="media-not-looked-at">
      <summary className="w-fit cursor-pointer text-xs font-medium">What was not looked at</summary>
      <div className="text-muted-foreground mt-2 grid gap-2 text-sm">
        <p>
          Headers and footers count as pages, and so does a page with an earlier version of a file. A file may be in use
          where nobody looked:
        </p>
        <ul className="grid list-disc gap-1 pl-5">
          {NOT_LOOKED_AT.map((place) => (
            <li key={place}>{place}</li>
          ))}
        </ul>
      </div>
    </details>
  );
}

function ReadAt({ at, onAgain }: { at: number; onAgain: () => void }) {
  return (
    <p className="text-muted-foreground text-xs">
      Read {when(new Date(at).toISOString())}.{' '}
      <button type="button" className={textButtonClass} onClick={onAgain}>
        Read again
      </button>
    </p>
  );
}

interface ListsProps {
  site: string;
  filter: MediaFilter;
  view: MediaView;
}

function Lists({ reading, filter, ...list }: ListsProps & { reading: Reading }) {
  const { older, newer } = reading;
  return (
    <>
      {older.length > 0 ? <NoPageList {...list} route={filter} items={older} /> : null}
      {newer.length > 0 ? (
        <section className="grid gap-3" aria-labelledby="media-new" data-testid="media-new">
          <div className="grid gap-1">
            <h2 id="media-new" className="font-semibold">
              New
            </h2>
            <p className="text-muted-foreground text-sm">
              With a current version of the last {NEW_DAYS} days: the page may not be previewed yet.
            </p>
          </div>
          <NoPageList {...list} route={filter} items={newer} />
        </section>
      ) : null}
    </>
  );
}

interface NoPageResultsProps extends ListsProps {
  asked: Asked<Reading>;
  /** How many files the selection has, on a page or not; null: not known. */
  files: number | null;
  onClear: () => void;
}

export function NoPageResults({ asked, files, onClear, ...list }: NoPageResultsProps) {
  const { answer: reading, failure, ask } = asked;
  if (failure !== null) return <MediaFailed failure={failure} onRetry={ask} />;
  if (reading === null) return <LoadingPictures text={LOOKING} />;
  if (isEmptySelection(reading, files)) return <NothingFits filter={list.filter} onClear={onClear} />;
  const { told } = reading;
  const why = noListText(told);
  const hasList = why === null && told.items.length > 0;
  return (
    <div className="grid gap-4" data-testid="media-no-page">
      {why === null ? null : (
        <Note title={NO_LIST} warning>
          {why}
        </Note>
      )}
      {why === null && !hasList ? (
        <EmptyState icon={ICON.noMatch}>{noneText(told, files, isWhole(list.filter))}</EmptyState>
      ) : null}
      {hasList ? <p className="max-w-prose text-sm">{foundText(told)}</p> : null}
      {hasList && isCut(told) ? (
        <Note title={CUT} warning>
          {cutText(told)}
        </Note>
      ) : null}
      <div className="grid gap-2">
        {hasList ? <p className="text-muted-foreground max-w-prose text-xs">{sumText(told)}</p> : null}
        <NotLookedAt />
        <ReadAt at={reading.at} onAgain={ask} />
      </div>
      {hasList ? <Lists reading={reading} {...list} /> : null}
    </div>
  );
}
