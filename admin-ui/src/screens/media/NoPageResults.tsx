// The files that stand on no page: what was looked at, the list, those that are new apart, and on demand what was not
// looked at. A list is shown only when both releases were read; else it is said why there is none.
import { LoadingPictures, MediaFailed, NothingFits, emptyText } from './MediaStates';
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
import { cn } from '@/lib/utils';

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
export function noPageSaid({ answer, failure }: Asked<Reading>, files: number | null, filter: MediaFilter): string {
  if (failure !== null) return '';
  if (answer === null) return LOOKING;
  return isEmptySelection(answer, files) ? emptyText(filter) : toldText(answer, files, isWhole(filter));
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

interface ReadAtProps {
  asked: Asked<Reading>;
  onAgain: () => void;
}

/** One button for every state, so that the focus stays on it while the answer is read again. */
function ReadAt({ asked: { answer, failure }, onAgain }: ReadAtProps) {
  const isReading = answer === null && failure === null;
  return (
    <p className="text-muted-foreground text-xs">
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
  onAgain: () => void;
  onClear: () => void;
}

/** What the answer says, before the files themselves. */
function Told({ reading, files, filter }: { reading: Reading; files: number | null; filter: MediaFilter }) {
  const { told } = reading;
  const why = noListText(told);
  if (why !== null) {
    return (
      <Note title={NO_LIST} warning>
        {why}
      </Note>
    );
  }
  if (told.items.length === 0) {
    return <EmptyState icon={ICON.noMatch}>{noneText(told, files, isWhole(filter))}</EmptyState>;
  }
  return (
    <>
      <p className="max-w-prose text-sm">{foundText(told)}</p>
      {isCut(told) ? (
        <Note title={CUT} warning>
          {cutText(told)}
        </Note>
      ) : null}
      <p className="text-muted-foreground max-w-prose text-xs">{sumText(told)}</p>
    </>
  );
}

export function NoPageResults({ asked, files, onAgain, onClear, ...list }: NoPageResultsProps) {
  const { answer: reading, failure } = asked;
  const { filter } = list;
  const isEmpty = reading !== null && isEmptySelection(reading, files);
  const hasList = reading !== null && noListText(reading.told) === null;
  return (
    <div className="grid gap-4" data-testid="media-no-page">
      {failure === null ? null : <MediaFailed failure={failure} onRetry={null} />}
      {isEmpty ? <NothingFits filter={filter} onClear={onClear} /> : null}
      {reading !== null && !isEmpty ? <Told reading={reading} files={files} filter={filter} /> : null}
      <div className="grid gap-2">
        {failure !== null || isEmpty ? null : <NotLookedAt />}
        <ReadAt asked={asked} onAgain={onAgain} />
      </div>
      {reading === null && failure === null ? <LoadingPictures text={LOOKING} /> : null}
      {hasList ? <Lists reading={reading} {...list} /> : null}
    </div>
  );
}
