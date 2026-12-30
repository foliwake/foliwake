// The list of Sources: one sheet, a row per source with its name (not its type), one subtitle line, the
// first leg of the strip with one status, and ⋯ for its actions. What needs the reader is said once, in a
// band under its row. A row opens the source's drawer.
import type { MouseEvent, ReactNode } from 'react';

import { useApp } from '../../app-context';
import type { Job, SiteView, SourceView } from '../../api/types';
import type { Operations } from '../../operations';
import { pluginName } from '../shared';
import { PUSH_COMMAND, awaitingPush } from './cli-push';
import { PushEmptyState } from './PushEmptyState';
import { AttentionBand, OpenFileIcon, SourceLegView } from './SourceLeg';
import { type Attention, sourceAttention, sourceLeg } from './source-leg';
import { type MenuItem, SourceMenu } from './SourceMenu';
import { isRemovalOffered } from './removal/removed-rows';
import { pagesWord, pageTotal, type View } from './source-status';
import { PauseOffer, SwitchDialog, useSwitch, verbOf } from './SourceSwitch';

import { SourceIcon } from '@/components/source-icon';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** How a drawer opens: the status view, or Edit settings (with the token field asked for). */
export type OpenSource = (id: string, event?: MouseEvent<HTMLElement>, mode?: 'status' | 'settings') => void;

/** «GitHub · /docs · 7 pages», or «Sent with foliwake preview · 4 pages». */
function Subtitle({ source, view }: { source: SourceView; view: View | null }) {
  const { plugins } = useApp();
  const count = view ? ` · ${pagesWord(pageTotal(view, source.id))}` : '';
  if (source.plugin === 'cli-push') {
    return (
      <>
        Sent with <code className="font-mono text-xs">{PUSH_COMMAND}</code>
        {count}
      </>
    );
  }
  const owns = source.owns.length ? ` · ${source.owns.join(', ')}` : '';
  return <>{`${pluginName(plugins, source.plugin)}${owns}${count}`}</>;
}

export function SourceTile({ source, className }: { source: SourceView; className?: string }) {
  return (
    <span
      className={cn('bg-muted/60 grid size-10 shrink-0 place-items-center rounded-md border [&_svg]:size-5', className)}
      aria-hidden="true"
    >
      <SourceIcon source={source} />
    </span>
  );
}

/** The one action of the band: «Add a token», or «Open the file». */
export function AttentionAction({ attention, onToken }: { attention: Attention; onToken: () => void }) {
  const outline = cn(buttonVariants({ variant: 'outline' }), 'whitespace-nowrap max-md:min-h-11');
  if (attention.action === 'token') {
    return (
      <button type="button" className={outline} onClick={onToken}>
        Add a token
      </button>
    );
  }
  if (attention.action === 'file' && attention.url) {
    return (
      <a className={outline} href={attention.url} target="_blank" rel="noopener noreferrer">
        Open the file
        <OpenFileIcon aria-hidden="true" />
      </a>
    );
  }
  return null;
}

interface RowProps {
  site: SiteView;
  source: SourceView;
  view: View | null;
  job: Job | null;
  ops: Operations;
  open: OpenSource;
  focused: boolean;
  /** Takes the source out for good; null: this account may not. */
  onRemove: ((source: SourceView) => void) | null;
}

function RowMenu({ site, source, ops, open, onRemove }: Omit<RowProps, 'view' | 'job' | 'focused'>) {
  const { api, sourcesAvailable } = useApp();
  const run = useSwitch(site, source);
  const canRun = sourcesAvailable && source.states.plugin === 'installed' && !site.problem;
  const busy = ops.runningFor(source.id) !== null;
  const update = () => void ops.start(() => api.preview(site.id, null, [source.id]));
  const snapshot = source.mode === 'snapshot';
  const items: MenuItem[] = [
    ...(snapshot
      ? [{ label: 'Update', onSelect: update, disabled: !canRun || !source.enabled || busy || awaitingPush(source) }]
      : []),
    { label: 'Edit settings', onSelect: () => open(source.id, undefined, 'settings') },
  ];
  // A Markdown folder has no kept copy to fall back on: it is not paused (as in its drawer).
  if (!(source.mode === 'working-folder' && source.enabled)) {
    items.push({ label: `${verbOf(source)}…`, onSelect: () => run.setAsking(true), disabled: run.busy, apart: true });
  }
  if (onRemove && isRemovalOffered(source)) {
    items.push({ label: 'Remove source…', onSelect: () => onRemove(source), disabled: run.busy });
  }
  return (
    <>
      <SourceMenu label={`More for ${source.displayName}`} items={items} />
      <SwitchDialog source={source} run={run} verb={verbOf(source)} />
    </>
  );
}

function Band({ children }: { children: ReactNode }) {
  const place = 'col-span-full mt-3.5 -mr-3 -mb-3.5 -ml-5 max-md:-mr-1 max-md:-ml-4';
  return (
    <div className={cn(place, '[li:last-child>&]:overflow-hidden [li:last-child>&]:rounded-b-xl')}>{children}</div>
  );
}

function SourceRow({ site, source, view, job, ops, open, focused, onRemove }: RowProps) {
  const leg = sourceLeg(source, view, job);
  const attention = sourceAttention(source, job);
  const waiting = awaitingPush(source);
  return (
    <li
      className={cn(
        'grid grid-cols-[2.5rem_minmax(0,1fr)_15rem_44px] items-center gap-x-4 py-3.5 pr-3 pl-5 not-first:border-t',
        'max-md:grid-cols-[2.5rem_minmax(0,1fr)_44px] max-md:gap-y-2 max-md:pr-1 max-md:pl-4',
        // The sheet does not clip: the menu of a row near its end reaches over the edge.
        'first:rounded-t-xl last:rounded-b-xl',
        focused && 'bg-accent/40',
      )}
      id={`source-${source.id}`}
      data-source={source.id}
    >
      <SourceTile source={source} className="max-md:self-start" />
      <button
        type="button"
        className="grid min-h-11 cursor-pointer justify-items-start gap-0.5 py-1 text-left [&:hover_.t]:underline"
        data-open-source={source.id}
        aria-haspopup="dialog"
        onClick={(e) => open(source.id, e)}
      >
        <span
          className="t text-[0.9375rem] font-semibold wrap-anywhere underline-offset-4"
          id={`source-${source.id}-title`}
        >
          {source.displayName}
        </span>
        <span className="text-muted-foreground text-[0.8125rem] wrap-anywhere" data-slot="source-meta">
          <Subtitle source={source} view={view} />
        </span>
      </button>
      <SourceLegView leg={leg} className="max-md:col-span-2 max-md:col-start-2 max-md:row-start-2" />
      <div className="max-md:col-start-3 max-md:row-start-1 max-md:self-start">
        <RowMenu site={site} source={source} ops={ops} open={open} onRemove={onRemove} />
      </div>
      {waiting ? (
        <div className="col-span-full mt-3">
          <PushEmptyState source={source} id={`push-${source.id}`} />
        </div>
      ) : null}
      {attention ? (
        <Band>
          <AttentionBand
            attention={attention}
            action={<AttentionAction attention={attention} onToken={() => open(source.id, undefined, 'settings')} />}
          />
        </Band>
      ) : null}
      <div className="col-span-full empty:hidden">
        <PauseOffer site={site} source={source} />
      </div>
    </li>
  );
}

export function SourceList({
  site,
  sources,
  view,
  ops,
  jobOf,
  open,
  focus,
  onRemove,
}: {
  site: SiteView;
  /** Those of the site that are listed. */
  sources: readonly SourceView[];
  view: View | null;
  ops: Operations;
  jobOf: (source: SourceView) => Job | null;
  open: OpenSource;
  focus: string | null;
  onRemove: RowProps['onRemove'];
}) {
  return (
    <section className="bg-card rounded-xl border" aria-label={`Sources of ${site.id}`}>
      <ul data-testid="source-list">
        {sources.map((source) => (
          <SourceRow
            key={source.id}
            site={site}
            source={source}
            view={view}
            job={jobOf(source)}
            ops={ops}
            open={open}
            focused={focus === source.id}
            onRemove={onRemove}
          />
        ))}
      </ul>
    </section>
  );
}
