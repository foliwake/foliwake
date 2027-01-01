// The last station of the Pages strip: what visitors see now. It is also the one place of Undo on Pages, right after a
// publication and after a reload alike. While live has no page it says so, and links to nothing.
import { formatElapsed, useElapsed } from '../../operations';
import { UNCOUNTED, nothingLiveText } from '../path/live-pages';
import type { PathStripProps } from '../path/strip-props';
import { plural, whenPrepared } from '../shared';
import type { UndoOffer } from './live-changes';
import { RegisterHead } from './RegisterLine';
import { FIGURE, OpenLink, Station } from './StationParts';

import { ICON } from '@/components/icons';
import { textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const CACHE_TEXT = {
  complete: 'Cache updated',
  pending: 'Cache update pending',
  unknown: 'Cache update not confirmed',
  'no-cache': null,
  'no-token': 'Cache without a purge token',
} as const;

function CacheLine({ three }: Pick<PathStripProps, 'three'>) {
  const text = three.cache && three.state !== 'publishing' ? CACHE_TEXT[three.cache] : null;
  if (text === null) return null;
  const tone = three.cache === 'complete' ? 'text-muted-foreground' : 'text-warning';
  return (
    <p className={cn('text-xs', tone)} data-testid="live-cache" data-cache={three.cache}>
      {text}
    </p>
  );
}

/** What is live, or how far the publication is that runs. */
function LiveLine({ props }: { props: PathStripProps }) {
  const { three, runningPublish } = props;
  const elapsed = useElapsed(runningPublish?.startedAt, runningPublish?.finishedAt ?? null);
  if (three.state === 'publishing') {
    const pages = plural(runningPublish?.pages?.length ?? 0, 'page');
    return (
      <p className="text-sm">
        Publishing {pages}… {formatElapsed(elapsed)}
      </p>
    );
  }
  if (props.livePages === 0) return <p className="text-sm">{nothingLiveText(props.liveGeneration)}</p>;
  if (props.liveGeneration === null) return <p className="text-sm">Not read yet</p>;
  return (
    <p className="text-sm">
      Version · {whenPrepared(props.liveAt).replace(/^on /, '')}
      {props.livePages === null ? `. ${UNCOUNTED}` : null}
    </p>
  );
}

function UndoButton({ undo }: { undo: UndoOffer }) {
  return (
    <button
      type="button"
      className={cn(textButtonClass, 'inline-flex items-center gap-1 text-sm underline')}
      aria-label="Undo the last publication…"
      title={undo.reason ?? undefined}
      disabled={undo.reason !== null}
      onClick={undo.onOpen}
      data-testid="undo-button"
    >
      <ICON.rollback className="size-3.5" aria-hidden="true" />
      Undo…
    </button>
  );
}

/** `stamp`: a publication of this tab just went live. `undo`: null when there is nothing to go back to. */
export function LiveStation({ props, stamp, undo }: { props: PathStripProps; stamp: boolean; undo: UndoOffer | null }) {
  const isEmpty = props.livePages === 0 || props.liveGeneration === null;
  return (
    <Station
      testId="step-live"
      state={isEmpty && props.three.state === 'live' ? 'none' : props.three.state}
      title="Live"
      head={<RegisterHead segment={null} quiet={isEmpty} done={stamp} />}
    >
      <p className={cn(FIGURE, isEmpty && 'text-muted-foreground')}>{isEmpty ? '—' : props.liveGeneration}</p>
      <LiveLine props={props} />
      {isEmpty ? null : <CacheLine three={props.three} />}
      {stamp ? (
        <p
          className="border-primary text-primary w-fit border-y-[3px] border-double px-2 text-xs font-bold tracking-widest uppercase"
          data-testid="live-stamp"
        >
          Live · version {props.liveGeneration}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-x-4 gap-y-1 empty:hidden">
        {props.liveUrl ? <OpenLink href={props.liveUrl} label="Open live" kind="site-live" /> : null}
        {undo ? <UndoButton undo={undo} /> : null}
      </div>
    </Station>
  );
}
