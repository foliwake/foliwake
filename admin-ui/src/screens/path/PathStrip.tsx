// The path strip: an edit travels source → preview → live, one card
// per step with its state, its count and one action. Pages and Overview show this one component
// (fed by one hook (use-site-path.ts); it replaced their header buttons (Reload,
// Update preview, Open preview, Open live). The states are decided in path-state.ts.
//
// Accessibility: a <section> labelled by its heading, an ordered list of the three steps (the arrows
// between them are decorative, aria-hidden); one polite live region on card 1's count line only (the
// elapsed time and progress chips are outside it); problems with the source are `role="alert"`; a
// disabled action always has its reason visible next to it (aria-describedby).
import { useId, type ReactNode } from 'react';

import type { Job, SiteView } from '../../api/types';
import { formatElapsed, useElapsed } from '../../operations';
import { siteHash } from '../../routes';
import { plural, whenPrepared } from '../shared';
import { type SourceRow, type Step1, type Step2, type Step3, countLine, sourceLabel, stepTone } from './path-state';
import { StepCard } from './PathCard';
import { FileList, time } from './pending-files';
import { PreviewProgress } from './PreviewProgress';
import { SourceRows, plainReason } from './SourceRows';

import { ICON, iconForSources } from '@/components/icons';
import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';
import { linkClass, textButtonClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export interface PathStripProps {
  site: SiteView;
  /** The sources the strip is about (the site's snapshot sources, else all of them). */
  sources: SiteView['sources'];
  one: Step1;
  /** Card 1's per-source rows when the strip shows several sources; null for one (path-state.ts sourceRows). */
  rows: SourceRow[] | null;
  two: Step2;
  three: Step3;
  previewAt: string | null;
  liveGeneration: number | null;
  liveAt: string | null;
  cacheDueAt: string | null;
  previewBase: string | null;
  liveBase: string | null;
  runningPreview: Job | null;
  runningPublish: Job | null;
  jobs: readonly Job[];
  /** The pending check: the time of the shown answer, whether one is in flight, why the last one failed. */
  checkedAt: string | null;
  checking: boolean;
  checkError: string | null;
  onTake: () => void;
  onCheck: () => void;
  /** When the selected snapshot of a source was fetched by the CLI (step1.fetchedElsewhere). */
  fetchedAt: string | null;
  /** Where «What goes live: N pages — …» sends the reader (Pages: its list below; Overview: Pages). */
  nextLink: { href: string; text: string };
  /** Card 3 also counts the live pages (Overview); left out on Pages, whose list shows them. */
  livePages?: number | null;
}

/** Source ID → display name for the file list's labels, or null when there are no rows (one source). */
const rowNames = (rows: SourceRow[] | null) => (rows ? new Map(rows.map((row) => [row.id, row.name])) : null);

export function PathStrip(props: PathStripProps) {
  const { site, one, two, three, runningPreview, runningPublish } = props;
  const label = sourceLabel(props.sources);
  const headingId = useId();
  const reason1 = useId();
  const countId = useId();
  const elapsed = useElapsed(runningPreview?.startedAt, runningPreview?.finishedAt ?? null);
  const publishElapsed = useElapsed(runningPublish?.startedAt, runningPublish?.finishedAt ?? null);
  const count = countLine(one.counts);
  const sourceName = (id: string) => site.sources.find((s) => s.id === id)?.displayName ?? id;
  const syncStep = runningPreview?.steps.find((s) => s.kind === 'sync' && s.state === 'running');

  // ---- card 1: the source
  const card1: ReactNode[] = [];
  if (one.state === 'running' && runningPreview) {
    const fetching = syncStep?.progress ? `Fetching from ${label.short}: ${syncStep.progress.done} of ${syncStep.progress.total}` : `Fetching from ${label.short}`;
    card1.push(<PreviewProgress key="progress" job={runningPreview} jobs={props.jobs} title="Take into preview" className="shadow-none" fetching={fetching} live={false} />);
  }
  const statusLine = (() => {
    if (one.state === 'checking') return `Checking ${label.short}…`;
    if (one.state === 'busy') return 'Already being fetched (CLI or another tab)…';
    if (one.state === 'running') return count ? `${count}: being taken into the preview` : 'Taking the latest edits into the preview';
    if (count) return count;
    if (one.state === 'none') return `No new edits in ${label.short}`;
    if (one.state === 'unsupported') return null;
    return one.total === null ? null : `No new edits in ${label.short}`;
  })();
  card1.push(
    <p key="count" id={countId} aria-live="polite" className={cn(one.state === 'none' && 'text-muted-foreground')} data-testid="pending-count">
      {statusLine}
    </p>,
  );
  card1.push(<SourceRows key="rows" site={site} rows={props.rows} />);
  if (one.counts.unknown > 0 && one.state !== 'running') {
    card1.push(
      <p key="unknown" className="text-muted-foreground text-xs" data-testid="pending-unknown">
        {plural(one.counts.unknown, 'file')} without a checksum: known after the fetch
      </p>,
    );
  }
  if (one.state !== 'running') {
    card1.push(<FileList key="files" files={one.files} sourceNames={rowNames(props.rows)} />);
  }
  if (one.fetchedElsewhere) {
    card1.push(
      <p key="elsewhere" className="text-xs" data-testid="fetched-elsewhere">
        Fetched {props.fetchedAt ? `at ${time(props.fetchedAt)} ` : ''}by the CLI; the preview is still older
      </p>,
    );
  }
  // A source with a row says its state there (an alert when unreachable or refused): no second line.
  const ownLines = one.notes.filter((note) => !props.rows?.some((row) => row.id === note.source));
  for (const note of ownLines) {
    const who = site.sources.length > 1 ? `${sourceName(note.source)}: ` : '';
    if (note.kind === 'access') {
      card1.push(
        <p key={`n-${note.source}`} role="alert" className="text-destructive text-xs" data-testid="pending-access">
          {who}Access to the folder was lost ({note.code}). Check the credentials in{' '}
          <a className={linkClass} href={siteHash(site.id, 'sources', note.source)}>
            Sources
          </a>
          .
        </p>,
      );
    } else if (note.kind === 'unreachable') {
      card1.push(
        <p key={`n-${note.source}`} role="alert" className="text-warning text-xs" data-testid="pending-unreachable">
          {who}
          {label.short === 'Drive' ? 'Drive' : sourceName(note.source)} is unreachable: {note.reason ? plainReason(note.reason) : note.code}.{props.checkedAt ? ` Showing data from ${time(props.checkedAt)}.` : ''}
          {note.retryAfterMs ? ` Checked again in ${Math.ceil(note.retryAfterMs / 1000)} s.` : ''}
        </p>,
      );
    } else if (note.kind === 'unsupported') {
      const source = site.sources.find((s) => s.id === note.source);
      const text =
        note.code === 'WORKING_FOLDER'
          ? 'Local folder: read when the preview is prepared'
          : note.code === 'CLI_PUSH'
            ? 'Content arrives from the CLI (foliwake source push)'
            : note.code === 'DISABLED'
              ? null
              : `Pending edits cannot be checked for ${source?.displayName ?? note.source}; a fetch reads the whole source.`;
      if (text) {
        card1.push(
          <p key={`n-${note.source}`} className="text-muted-foreground text-xs" data-testid="pending-unsupported">
            {site.sources.length > 1 && note.code !== 'WORKING_FOLDER' && note.code !== 'CLI_PUSH' ? '' : who}
            {text}
          </p>,
        );
      }
    }
  }
  if (props.checkError && one.state !== 'running') {
    card1.push(
      <p key="err" role="alert" className="text-warning text-xs" data-testid="pending-error">
        {label.short === 'Drive' ? 'Drive' : 'The source'} could not be checked: {props.checkError}.{props.checkedAt ? ` Showing data from ${time(props.checkedAt)}.` : ''}
      </p>,
    );
  }
  card1.push(
    <p key="checked" className="text-muted-foreground flex flex-wrap items-center gap-x-1 text-xs" data-testid="pending-checked">
      {props.checking && one.state !== 'checking' ? (
        <>
          <Spinner className="size-3" /> checking…
        </>
      ) : props.checkedAt ? (
        <>checked at {time(props.checkedAt)} ·</>
      ) : null}
      {!props.checking ? (
        <button type="button" className={cn(textButtonClass, 'min-h-6')} onClick={props.onCheck} data-testid="check-now">
          {props.checkError || one.notes.some((n) => n.kind === 'unreachable') ? 'Retry' : 'Check now'}
        </button>
      ) : null}
    </p>,
  );

  const take = (
    <Button
      type="button"
      className="w-full md:w-fit"
      variant={one.button.primary ? 'default' : 'outline'}
      disabled={one.button.disabled}
      aria-describedby={one.button.disabled && one.button.reason ? (one.button.reason === statusLine ? countId : reason1) : undefined}
      onClick={props.onTake}
      data-testid="take-into-preview"
      data-kind={one.button.kind}
    >
      {one.state === 'running' ? (
        <>
          <Spinner />
          Fetching… {formatElapsed(elapsed)}
        </>
      ) : (
        <>
          <ICON.take aria-hidden="true" />
          {one.button.label}
        </>
      )}
    </Button>
  );

  // ---- card 2: the preview
  const card2: ReactNode[] = [];
  if (two.state === 'none') card2.push(<p key="none">No preview yet</p>);
  else {
    card2.push(<p key="at">Prepared {whenPrepared(props.previewAt)}</p>);
    card2.push(<p key="diff">{two.differing > 0 ? `${plural(two.differing, 'page')} ${two.differing === 1 ? 'differs' : 'differ'} from live` : 'Matches live'}</p>);
    card2.push(
      <p key="code" className="text-muted-foreground text-xs" data-testid="preview-code-state" data-code={two.code ?? 'unknown'}>
        {two.code === 'pending' ? (
          <>
            Code: new code waiting for release (
            <a className={linkClass} href={siteHash(site.id, 'frontend')}>
              Frontend
            </a>
            )
          </>
        ) : two.code === 'same' ? (
          'Code: same as live'
        ) : (
          'Code: other than live — rebuild the preview'
        )}
      </p>,
    );
    for (const message of two.outdated) {
      card2.push(
        <p key={`o-${message}`} className="text-warning text-xs" data-testid="preview-outdated">
          Outdated: {message}
        </p>,
      );
    }
    if (two.liveMoved) {
      card2.push(
        <p key="moved" className="text-muted-foreground text-xs" data-testid="preview-live-moved">
          Live was published after this preview
        </p>,
      );
    }
  }
  if (two.state === 'updating') {
    card2.push(
      <p key="updating" className="text-muted-foreground text-xs">
        The current preview and live are unchanged until the new one is ready
      </p>,
    );
  }
  const openPreview =
    props.previewBase && two.state !== 'none' ? (
      <Button asChild variant="outline" className="w-full md:w-fit">
        <a href={`${props.previewBase}/`} target="_blank" rel="noopener noreferrer" data-link="site-preview">
          Open preview
          <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
        </a>
      </Button>
    ) : null;

  // ---- card 3: live
  const card3: ReactNode[] = [];
  if (three.state === 'publishing') {
    const count3 = runningPublish?.pages?.length ?? 0;
    card3.push(
      <p key="pub">
        Publishing {plural(count3, 'page')}… {formatElapsed(publishElapsed)}
      </p>,
    );
    card3.push(
      <p key="pub2" className="text-muted-foreground text-xs">
        Live does not change until the commit
      </p>,
    );
  } else if (props.liveGeneration === null) card3.push(<p key="none">Nothing is live yet</p>);
  else card3.push(<p key="v">Version {props.liveGeneration} · {whenPrepared(props.liveAt)}</p>);
  const showLivePages = props.livePages != null && props.liveGeneration !== null && three.state !== 'publishing';
  if (showLivePages) {
    card3.push(
      <p key="pages" data-testid="live-pages">
        {plural(props.livePages ?? 0, 'page')} live
      </p>,
    );
  }
  const cacheText: Record<NonNullable<Step3['cache']>, string> = {
    complete: 'Cache updated',
    pending: `Cache update pending${props.cacheDueAt ? ` (until ${time(props.cacheDueAt)})` : ''}`,
    unknown: 'Cache update not confirmed — foliwake operation recover --wait',
    'no-cache': 'No cache',
    'no-token': 'Cache without a purge token',
  };
  if (three.cache && three.state !== 'publishing') {
    card3.push(
      <p key="cache" className={cn('text-xs', three.cache === 'pending' || three.cache === 'unknown' ? 'text-warning' : 'text-muted-foreground')} data-testid="live-cache" data-cache={three.cache}>
        {cacheText[three.cache]}
      </p>,
    );
  }
  if (three.state !== 'publishing' && two.state !== 'none') {
    card3.push(
      <p key="next" className="text-xs" data-testid="live-next">
        {three.next !== null ? (
          <>
            What goes live: {plural(three.next, 'page')} —{' '}
            <a className={linkClass} href={props.nextLink.href}>
              {props.nextLink.text}
            </a>
          </>
        ) : (
          'Nothing to publish: the preview matches live'
        )}
      </p>,
    );
  }
  const openLive = props.liveBase && props.liveGeneration !== null ? (
    <Button asChild variant="outline" className="w-full md:w-fit">
      <a href={`${props.liveBase}/`} target="_blank" rel="noopener noreferrer" data-link="site-live">
        Open live
        <ICON.external className="size-3.5 shrink-0" aria-hidden="true" />
      </a>
    </Button>
  ) : null;

  return (
    <section aria-labelledby={headingId} className="mb-4" data-testid="path-strip">
      <h2 id={headingId} className="sr-only">
        Path of an edit: {label.long}, preview, live
      </h2>
      <ol className="grid gap-6 md:grid-cols-3 md:gap-8">
        <StepCard n={1} title={`In ${label.long}`} icon={iconForSources(props.sources)} tone={stepTone({ step: 1, state: one.state })} testId="step-source" state={one.state} action={take} reason={one.button.disabled && one.button.reason !== statusLine ? one.button.reason : null} reasonId={reason1}>
          {card1}
        </StepCard>
        <StepCard n={2} title="Preview" icon={ICON.preview} tone={stepTone({ step: 2, state: two.state, differing: two.differing })} testId="step-preview" state={two.state} action={openPreview}>
          {card2}
        </StepCard>
        <StepCard n={3} title="Live" icon={ICON.live} tone={stepTone({ step: 3, state: three.state, cache: three.cache })} testId="step-live" state={three.state} action={openLive}>
          {card3}
        </StepCard>
      </ol>
    </section>
  );
}
