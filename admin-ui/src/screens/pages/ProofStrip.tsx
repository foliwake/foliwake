// The strip of Pages (approved mock): one ruled sheet, Sources → Preview → Live, with serif figures at display
// size, the register line between the stations (RegisterLine.tsx), and one action in its own column that
// changes with the state (strip-state.ts): Build first preview, Update preview (N), Publish N pages…,
// Publishing…, or nothing once nothing is waiting. The layout follows the width of the strip, not of the window (the
// rail beside it takes its share): a narrower strip has the action under the stations, a narrow one stacks them with
// the line down the left. On a phone the action sits in the sticky bar at the bottom.
//
// Accessibility: a <section> with a heading, the stations an ordered list; the line is decorative and each
// station says its state in words; the pending count is the one polite live region.
import { useId, type ReactNode } from 'react';

import { formatElapsed, useElapsed } from '../../operations';
import { plural, whenPrepared } from '../shared';
import { sourceLabel } from '../path/path-state';
import { statusLine as statusOf } from '../path/path-texts';
import { SourceNotes } from '../path/source-notes';
import type { PathStripProps } from '../path/strip-props';
import { RegisterHead, SegmentLabel } from './RegisterLine';
import { type Segment, type StripAction, actionNote, stripTime } from './strip-state';
import { TakeButton, UpdateProgress } from './TakeButton';

import { ICON } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { linkClass } from '@/lib/classes';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { PhoneActionBar } from '@/shell/ActionBar';
import { usePhone } from '@/shell/use-phone';

export interface StripActionProps {
  action: StripAction | null;
  segments: { sources: Segment; live: Segment };
  /** Publish is refused now (blocked reasons are listed under the strip). */
  publishBlocked: boolean;
  /** Pages are being chosen for the storage graph: the list's ticks are not those of publishing. */
  choosingForGraph: boolean;
  onPublish: () => void;
  /** The confirmation is being prepared (the server resolves the selection). */
  resolving: boolean;
  /** «Live · version N»: a publication of this tab just went live. */
  stamp: boolean;
  /** «Undo» of the last publication (live-changes.tsx); null: nothing to go back to. */
  undo: ReactNode;
  firstSource: string | null;
}

const STATION = 'flex min-w-0 gap-3 p-5 @max-xl:not-first:border-t @xl:flex-col @xl:gap-2 @xl:not-first:border-l';
const FIGURE = 'font-display text-5xl leading-none font-[450] @4xl:text-6xl';

function Station({
  testId,
  state,
  head,
  title,
  children,
}: {
  testId: string;
  state: string;
  head: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <li className={STATION} data-testid={testId} data-state={state}>
      {head}
      <div className="grid min-w-0 content-start gap-1.5">
        <h3 className="text-muted-foreground text-sm font-semibold">{title}</h3>
        {children}
      </div>
    </li>
  );
}

function OpenLink({ href, label, kind }: { href: string; label: string; kind: string }) {
  return (
    <a
      className={cn(linkClass, 'inline-flex w-fit items-center gap-1 text-sm underline')}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-link={kind}
    >
      {label}
      <ICON.external className="size-3.5" aria-hidden="true" />
    </a>
  );
}

function SourcesStation({ props, strip }: { props: PathStripProps; strip: StripActionProps }) {
  const { one } = props;
  const short = sourceLabel(props.sources).short;
  const empty = props.two.state === 'none' && one.waiting === 0;
  const takeHere = (strip.action === null || strip.action.kind === 'publish') && !one.button.disabled;
  return (
    <Station
      testId="step-source"
      state={one.state}
      title="Sources"
      head={<RegisterHead segment={strip.segments.sources} />}
    >
      <p className={cn(FIGURE, one.waiting > 0 && 'text-mark')}>
        {empty ? props.sources.length : one.waiting}
        <span className="text-muted-foreground ml-2 font-sans text-base">
          {empty ? plural(props.sources.length, 'source').replace(/^\d+ /, '') : 'waiting'}
        </span>
      </p>
      <SegmentLabel segment={strip.segments.sources} />
      <p className="text-muted-foreground text-xs" aria-live="polite" data-testid="pending-count">
        {statusOf(one, short)}
      </p>
      {one.state === 'running' && props.runningPreview ? <UpdateProgress props={props} short={short} /> : null}
      <SourceNotes props={props} short={short} />
      {takeHere ? <TakeButton props={props} main={false} first={false} /> : null}
    </Station>
  );
}

function PreviewStation({ props, strip }: { props: PathStripProps; strip: StripActionProps }) {
  const { two } = props;
  const none = two.state === 'none';
  return (
    <Station
      testId="step-preview"
      state={two.state}
      title="Preview"
      head={<RegisterHead segment={strip.segments.live} quiet={none} />}
    >
      <p className={cn(FIGURE, none && 'text-muted-foreground')}>{none ? '—' : stripTime(props.previewAt)}</p>
      <SegmentLabel segment={strip.segments.live} />
      <p className={cn('text-sm', two.differing > 0 && 'text-mark font-semibold')} data-testid="preview-diff">
        {none
          ? 'No preview yet'
          : two.differing > 0
            ? `${two.differing} ${two.differing === 1 ? 'differs' : 'differ'} from live`
            : 'Same as live'}
      </p>
      {none ? null : <p className="text-muted-foreground text-xs">Prepared {whenPrepared(props.previewAt)}</p>}
      {two.code === 'pending' || two.code === 'other' ? (
        <p className="text-muted-foreground text-xs" data-testid="preview-code-state" data-code={two.code}>
          {two.code === 'pending' ? 'New code is waiting for its release' : 'Code other than live: update the preview'}
        </p>
      ) : null}
      {two.outdated.map((message) => (
        <p key={message} className="text-warning text-xs" data-testid="preview-outdated">
          Outdated: {message}
        </p>
      ))}
      {two.liveMoved ? (
        <p className="text-muted-foreground text-xs" data-testid="preview-live-moved">
          Live was published after this preview
        </p>
      ) : null}
      {props.previewBase && !none ? (
        <OpenLink href={`${props.previewBase}/`} label="Open preview" kind="site-preview" />
      ) : null}
    </Station>
  );
}

const CACHE_TEXT = {
  complete: 'Cache updated',
  pending: 'Cache update pending',
  unknown: 'Cache update not confirmed',
  'no-cache': null,
  'no-token': 'Cache without a purge token',
} as const;

/** «yet» only before anything was live: a new site starts with an empty version 1. */
function nothingLiveText({ liveGeneration, isLiveEmpty }: PathStripProps): string {
  if (isLiveEmpty === null) return 'Not known: the code of live could not be read';
  return liveGeneration === null || liveGeneration <= 1 ? 'Nothing is live yet' : 'Nothing is live now';
}

function LiveStation({ props, strip }: { props: PathStripProps; strip: StripActionProps }) {
  const { three, runningPublish } = props;
  const elapsed = useElapsed(runningPublish?.startedAt, runningPublish?.finishedAt ?? null);
  const none = props.liveGeneration === null || props.isLiveEmpty !== false;
  const cache = three.cache && !none && three.state !== 'publishing' ? CACHE_TEXT[three.cache] : null;
  return (
    <Station
      testId="step-live"
      state={three.state}
      title="Live"
      head={<RegisterHead segment={null} quiet={none} done={strip.stamp} />}
    >
      <p className={cn(FIGURE, none && 'text-muted-foreground')}>{none ? '—' : props.liveGeneration}</p>
      {three.state === 'publishing' ? (
        <p className="text-sm">
          Publishing {plural(runningPublish?.pages?.length ?? 0, 'page')}… {formatElapsed(elapsed)}
        </p>
      ) : (
        <p className="text-sm">
          {none ? nothingLiveText(props) : `Version · ${whenPrepared(props.liveAt).replace(/^on /, '')}`}
        </p>
      )}
      {cache ? (
        <p
          className={cn('text-xs', three.cache === 'complete' ? 'text-muted-foreground' : 'text-warning')}
          data-testid="live-cache"
          data-cache={three.cache}
        >
          {cache}
        </p>
      ) : null}
      {strip.stamp ? (
        <p
          className="border-primary text-primary w-fit border-y-[3px] border-double px-2 text-xs font-bold tracking-widest uppercase"
          data-testid="live-stamp"
        >
          Live · version {props.liveGeneration}
        </p>
      ) : null}
      {props.liveBase && !none ? <OpenLink href={`${props.liveBase}/`} label="Open live" kind="site-live" /> : null}
      {strip.undo}
    </Station>
  );
}

/** The one action; rendered once, in the action column or (on a phone) in the sticky bar. */
function MainAction({ props, strip }: { props: PathStripProps; strip: StripActionProps }) {
  const { action } = strip;
  if (!action) return null;
  if (action.kind === 'first' || action.kind === 'update' || action.kind === 'updating') {
    return <TakeButton props={props} main first={action.kind === 'first'} />;
  }
  const publishing = action.kind === 'publishing';
  const label = publishing
    ? 'Publishing…'
    : strip.resolving
      ? 'Checking the selection…'
      : `Publish ${plural(action.count, 'page')}…`;
  return (
    <Button
      type="button"
      size="lg"
      className="w-full @xl:max-w-80"
      disabled={publishing || strip.publishBlocked || strip.choosingForGraph || action.count === 0}
      aria-busy={strip.resolving || undefined}
      aria-describedby="blocked-reasons"
      onClick={strip.onPublish}
      data-testid="publish-button"
    >
      {publishing || strip.resolving ? <Spinner /> : null}
      {label}
    </Button>
  );
}

export function ProofStrip({ props, strip }: { props: PathStripProps; strip: StripActionProps }) {
  const headingId = useId();
  const phone = usePhone();
  return (
    <section
      aria-labelledby={headingId}
      className="bg-card text-card-foreground @container mb-6 overflow-hidden rounded-xl border"
      data-testid="path-strip"
    >
      <h2 id={headingId} className="sr-only">
        From your sources to live
      </h2>
      <div className="grid @xl:grid-cols-3 @4xl:grid-cols-[repeat(3,minmax(0,1fr))_minmax(13rem,16rem)]">
        <ol className="contents">
          <SourcesStation props={props} strip={strip} />
          <PreviewStation props={props} strip={strip} />
          <LiveStation props={props} strip={strip} />
        </ol>
        <div
          className={cn(
            'grid content-center justify-items-center gap-2 p-5 text-center',
            '@max-4xl:border-t @xl:@max-4xl:col-span-3 @4xl:border-l',
          )}
          data-testid="strip-action"
        >
          {phone ? null : <MainAction props={props} strip={strip} />}
          <p className="text-muted-foreground text-sm">
            {actionNote(strip.action, strip.firstSource, strip.choosingForGraph)}
          </p>
        </div>
      </div>
      {phone ? (
        <PhoneActionBar>
          <MainAction props={props} strip={strip} />
        </PhoneActionBar>
      ) : null}
    </section>
  );
}
