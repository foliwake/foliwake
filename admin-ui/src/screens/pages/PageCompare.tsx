// The page drawer's comparison (moved out of PageDrawer.tsx): the stored live and prepared versions side
// by side, as plain text from the server (never rendered as HTML), with diff marks in the vermilion
// «change» ink of DESIGN.md. A line only live has is marked removed (− and struck through), a line only
// the preview has added (+); each mark also has a word for screen readers, so colour is never the only cue.
import { Info } from 'lucide-react';

import { type LineDiff, type MarkedLine, changedCount, lineDiff } from './line-diff';
import type { CompareBody, CompareSide, PageCompare } from '../../api/types';

import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export type Loaded<T> =
  { state: 'loading' } | { state: 'done'; value: T } | { state: 'failed'; code: string; message: string };

const MARK_WORD = { added: 'Added: ', removed: 'Removed: ' } as const;
const MARK_SIGN = { added: '+', removed: '−' } as const;

/** Why the comparison cannot be shown, or null when it can. */
function CompareProblem({
  compare,
  onRefresh,
}: {
  compare: Extract<Loaded<PageCompare>, { state: 'failed' }>;
  onRefresh: () => void;
}) {
  if (compare.code === 'PREVIEW_CHANGED') {
    return (
      <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert" data-testid="compare-preview-changed">
        <p>
          The preview changed after this list was read, so the version shown here is no longer current.{' '}
          <button type="button" className={textButtonClass} onClick={onRefresh}>
            Refresh the page list
          </button>
        </p>
      </div>
    );
  }
  if (compare.code === 'PAGE_UNKNOWN')
    return <p className="text-muted-foreground">This page is neither in the prepared preview nor on live.</p>;
  if (compare.code === 'NOT_FOUND' || compare.code === 'HTTP_404')
    return <p className="text-muted-foreground">This admin server cannot show stored page versions yet.</p>;
  return (
    <p className="text-warning text-sm" data-testid="compare-failed">
      The stored versions could not be read: {compare.message}
    </p>
  );
}

/** The marks of one version of the page: its text, and its sections when both sides have them. */
interface BodyDiff {
  text: LineDiff;
  sections: LineDiff | null;
}

/** Marks only when both sides exist: a new or a removed version differs as a whole. */
function bodyDiff(live: CompareBody | null | undefined, preview: CompareBody | null | undefined): BodyDiff | null {
  if (!live || !preview) return null;
  const sections =
    live.sections && preview.sections ? lineDiff(live.sections.join('\n'), preview.sections.join('\n')) : null;
  return { text: lineDiff(live.text, preview.text), sections };
}

/** Whether the whole texts are here: of a shortened one only the beginning is, and it says nothing of the rest. */
const hasWholeTexts = ({ truncated, full }: CompareSide): boolean => !truncated && !full?.truncated;

/** The two sides say the same in every version, and the same readers get them. */
function sameTexts(live: CompareSide, preview: CompareSide): boolean {
  if (!hasWholeTexts(live) || !hasWholeTexts(preview)) return false;
  return (
    live.text === preview.text && live.full?.text === preview.full?.text && live.full?.right === preview.full?.right
  );
}

/** Another right over the same text changes who reads it: said in words, since no line has a mark. */
function RightChange({ live, preview }: { live: CompareSide | null; preview: CompareSide | null }) {
  const [from, to] = [live?.full?.right, preview?.full?.right];
  if (from === undefined || to === undefined || from === to) return null;
  return (
    <p className="text-sm" data-testid="compare-right-change">
      The full version is for readers with <strong>{to}</strong> now. On live it is for readers with{' '}
      <strong>{from}</strong>.
    </p>
  );
}

export function CompareView({ compare, onRefresh }: { compare: Loaded<PageCompare> | null; onRefresh: () => void }) {
  if (compare === null)
    return <p className="text-muted-foreground">No preview is prepared, so there is nothing to put side by side.</p>;
  if (compare.state === 'loading')
    return (
      <p className="text-muted-foreground" role="status">
        Reading the stored versions…
      </p>
    );
  if (compare.state === 'failed') return <CompareProblem compare={compare} onRefresh={onRefresh} />;
  const { live, preview, same } = compare.value;
  const open = same ? null : bodyDiff(live, preview);
  const full = same ? null : bodyDiff(live?.full, preview?.full);
  return (
    <>
      {same ? <p data-testid="compare-same">The stored live and prepared versions are identical.</p> : null}
      {!same && live && preview && sameTexts(live, preview) ? (
        <p className="text-warning text-sm" data-testid="compare-structure-note">
          The text is the same, but these versions differ: sections, block settings or something else plain text cannot
          show. Check the page itself in the preview.
        </p>
      ) : null}
      {open ? <DiffSummary diff={open.text} testId="compare-diff-summary" /> : null}
      {full ? (
        <DiffSummary diff={full.text} version="In the full version: " testId="compare-full-diff-summary" />
      ) : null}
      <RightChange live={live} preview={preview} />
      <div className="grid gap-3 md:grid-cols-2">
        <CompareColumn
          label="Live"
          side={live}
          open={{ lines: open?.text.live, sections: open?.sections?.live }}
          full={{ lines: full?.text.live, sections: full?.sections?.live }}
          empty="Not on live yet."
          testId="compare-live"
        />
        <CompareColumn
          label="Prepared preview"
          side={preview}
          open={{ lines: open?.text.preview, sections: open?.sections?.preview }}
          full={{ lines: full?.text.preview, sections: full?.sections?.preview }}
          empty="Removed from the preview."
          testId="compare-preview"
          prepared
        />
      </div>
    </>
  );
}

/** «2 lines added · 1 removed, marked below»: what the marks show, in words. */
function DiffSummary({ diff, version = '', testId }: { diff: LineDiff; version?: string; testId: string }) {
  const { added, removed } = changedCount(diff);
  if (added + removed === 0) return null;
  const parts = [
    added ? `${added} ${added === 1 ? 'line' : 'lines'} added` : null,
    removed ? `${removed} removed` : null,
  ].filter(Boolean);
  return (
    <p className="text-sm" data-testid={testId}>
      {version}
      <span className="text-mark font-medium">{parts.join(' · ')}</span>, marked below.
      {diff.complete ? '' : ' The texts are too long to mark every line.'}
    </p>
  );
}

/** One line of a version: marked when the other version does not have it. */
function Line({ line }: { line: MarkedLine }) {
  if (line.mark === 'same' || line.text.trim() === '') {
    return (
      <span className="block min-h-[1lh]" data-line>
        {line.text}
      </span>
    );
  }
  return (
    <span
      className={cn(
        'bg-mark-surface text-mark -mx-1 block rounded-sm px-1',
        line.mark === 'removed' && 'decoration-mark/60 line-through',
      )}
      data-line
      data-mark={line.mark}
    >
      <span className="sr-only">{MARK_WORD[line.mark]}</span>
      <span className="mr-1 font-mono select-none" aria-hidden="true">
        {MARK_SIGN[line.mark]}
      </span>
      {line.text}
    </span>
  );
}

/** The marked lines of one side of a version; absent: shown without marks. */
interface Marks {
  lines: MarkedLine[] | undefined;
  sections: MarkedLine[] | undefined;
}

/** One stored body: its sections and its text. */
function VersionText({ body, marks: { lines, sections } }: { body: CompareBody; marks: Marks }) {
  return (
    <>
      {body.sections ? (
        <ul className="text-muted-foreground list-disc pl-5 text-xs" data-testid="compare-sections">
          {(sections ?? body.sections.map((text): MarkedLine => ({ text, mark: 'same' }))).map((line, index) => (
            <li key={`${index}-${line.text}`}>
              <Line line={line} />
            </li>
          ))}
        </ul>
      ) : null}
      <div
        className="bg-muted/40 max-h-80 overflow-y-auto rounded-md p-2 text-xs wrap-anywhere whitespace-pre-wrap"
        data-slot="compare-text"
      >
        {lines ? lines.map((line, index) => <Line key={index} line={line} />) : body.text}
      </div>
      {body.truncated ? (
        <small className="text-muted-foreground flex items-center gap-1 text-xs">
          <Info className="size-3.5 shrink-0" aria-hidden="true" /> Shortened: only the beginning of this version is
          shown.
        </small>
      ) : null}
    </>
  );
}

const versionNameClass = 'text-muted-foreground text-xs font-medium';

/** The texts of one side: one, or on a page with closed blocks the public and the full one. */
function SideTexts({ side, open, full }: { side: CompareSide; open: Marks; full: Marks }) {
  if (side.full === undefined) return <VersionText body={side} marks={open} />;
  return (
    <>
      <span className={versionNameClass}>Public version</span>
      <VersionText body={side} marks={open} />
      <div className="grid gap-1.5" data-testid="compare-full">
        <span className={versionNameClass}>Full version, for readers with {side.full.right}</span>
        <VersionText body={side.full} marks={full} />
      </div>
    </>
  );
}

function CompareColumn({
  label,
  side,
  open,
  full,
  empty,
  testId,
  prepared = false,
}: {
  label: string;
  side: CompareSide | null;
  open: Marks;
  full: Marks;
  empty: string;
  testId: string;
  prepared?: boolean;
}) {
  return (
    <div
      className={cn('grid content-start gap-1.5 rounded-lg border p-3 text-sm', prepared && 'bg-accent/40')}
      data-testid={testId}
    >
      <span className="text-muted-foreground text-xs font-semibold tracking-wider uppercase">{label}</span>
      {side ? (
        <>
          <strong className="font-semibold">{side.title ?? side.path}</strong>
          {side.description ? <p className="text-muted-foreground">{side.description}</p> : null}
          <SideTexts side={side} open={open} full={full} />
        </>
      ) : (
        <p className="text-muted-foreground">{empty}</p>
      )}
    </div>
  );
}
