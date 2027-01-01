// The strip of Pages (approved mock): one ruled sheet, Sources → Preview → Live, with serif figures at display
// size, the register line between the stations (RegisterLine.tsx), and one action in its own column that
// changes with the state (strip-state.ts): Build first preview, Update preview (N), Publish N pages…,
// Publishing…, or nothing once nothing is waiting. A narrower strip has the action under the stations, and a narrow
// one stacks them with the line down the left. On a phone the action sits in the sticky bar at the bottom.
//
// Accessibility: a <section> with a heading, the stations an ordered list; the line is decorative and each
// station says its state in words; the pending count is the one polite live region.
import { useId } from 'react';

import { plural, whenPrepared } from '../shared';
import { sourceLabel } from '../path/path-state';
import { statusLine as statusOf } from '../path/path-texts';
import { SourceNotes } from '../path/source-notes';
import type { PathStripProps } from '../path/strip-props';
import type { UndoOffer } from './live-changes';
import { LiveStation } from './LiveStation';
import { RegisterHead, SegmentLabel } from './RegisterLine';
import { FIGURE, OpenLink, Station } from './StationParts';
import { type Segment, type StripAction, actionNote, stripTime } from './strip-state';
import { TakeButton, UpdateProgress } from './TakeButton';

import { Spinner } from '@/components/spinner';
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
  /** Back to the version before the last publication; null: nothing to go back to. */
  undo: UndoOffer | null;
  firstSource: string | null;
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
      {two.liveMoved && two.differing > 0 ? (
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

/** The one action; rendered once, in the action column or (on a phone) in the sticky bar. */
function MainAction({ props, strip }: { props: PathStripProps; strip: StripActionProps }) {
  const { action } = strip;
  if (!action || action.kind === 'send') return null;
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
          <LiveStation props={props} stamp={strip.stamp} undo={strip.undo} />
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
