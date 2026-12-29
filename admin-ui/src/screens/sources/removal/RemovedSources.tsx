// Under the list of sources: removals that go on now, those that are not finished, and sources whose files have still
// to go. One button goes on from what the plan says. Nothing is shown when nothing is left.
import { useEffect } from 'react';

import { pluginName } from '../../shared';
import { useApp } from '../../../app-context';
import { focusRemovedIfLost } from './focus-removed';
import { type RemovedRow, type RowState, settledRow } from './removed-rows';
import { statusText } from './removal-texts';
import type { OpenRemoval } from './site-removals';
import type { SourceRemovals } from './use-source-removals';

import { SourceIcon } from '@/components/source-icon';
import { Spinner } from '@/components/spinner';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const rowClass = cn(
  'grid grid-cols-[2.5rem_minmax(0,1fr)_minmax(0,15rem)_5.5rem] items-center gap-x-4 gap-y-2 py-3.5 pr-5 pl-5',
  'not-first:border-t max-md:grid-cols-[2.5rem_minmax(0,1fr)] max-md:px-4',
);

const TITLE_TONE: Readonly<Record<RowState, string>> = {
  unfinished: 'text-warning',
  repair: 'text-warning',
  unread: 'text-warning',
  waiting: 'text-muted-foreground',
  reading: 'text-muted-foreground',
};

function Name({ source, plugin, name }: { source: string; plugin: string; name: string }) {
  const { plugins } = useApp();
  return (
    <>
      <span className="bg-muted/60 grid size-10 place-items-center rounded-md border [&_svg]:size-5" aria-hidden="true">
        <SourceIcon source={{ plugin: plugin }} />
      </span>
      <div className="grid gap-0.5">
        <strong className="w-fit text-[0.9375rem] font-semibold wrap-anywhere" tabIndex={-1} data-removed-name={source}>
          {name}
        </strong>
        {plugin ? <span className="text-muted-foreground text-[0.8125rem]">{pluginName(plugins, plugin)}</span> : null}
      </div>
    </>
  );
}

const besideClass = 'max-md:col-start-2';

/** `name`: what people call it, while this page still knows. */
function LeftRow({ row, name = row.source, show }: { row: RemovedRow; name?: string; show: SourceRemovals['show'] }) {
  const { source, plugin, state, title, note } = row;
  return (
    <li className={rowClass} data-removed-source={source} data-state={state}>
      <Name source={source} plugin={plugin} name={name} />
      <p className={cn('text-[0.8125rem] leading-[1.3]', besideClass)}>
        <strong className={cn('block font-semibold', TITLE_TONE[state])}>{title}</strong>
        <span className="text-muted-foreground wrap-anywhere">{note}</span>
      </p>
      {state === 'waiting' || state === 'reading' ? null : (
        <Button
          type="button"
          variant="outline"
          className={cn('w-fit justify-self-end max-md:min-h-11 max-md:justify-self-start', besideClass)}
          onClick={() => show(source, name)}
        >
          Go on…<span className="sr-only"> with {name}</span>
        </Button>
      )}
    </li>
  );
}

function WorkingRow({ removal, show }: { removal: OpenRemoval; show: SourceRemovals['show'] }) {
  const { source, name, run } = removal;
  return (
    <li className={rowClass} data-removed-source={source} data-state="working">
      <Name source={source} plugin="" name={name} />
      <p className={cn('flex items-center gap-2 text-[0.8125rem]', besideClass)} role="status">
        <Spinner className="text-primary size-4" /> {statusText(run.view)}
      </p>
      <Button
        type="button"
        variant="outline"
        className={cn('w-fit justify-self-end max-md:min-h-11 max-md:justify-self-start', besideClass)}
        onClick={() => show(source, name)}
      >
        Show<span className="sr-only"> the removal of {name}</span>
      </Button>
    </li>
  );
}

export function RemovedSources({ removals }: { removals: SourceRemovals }) {
  const { rows, working, settled, open, show, readAgain, takeFocus } = removals;
  useEffect(() => {
    if (rows.isWhole === null) return;
    const source = takeFocus();
    if (source !== null) focusRemovedIfLost(source);
  }, [rows, takeFocus]);
  const over = settled.filter(({ source }) => source !== open?.source);
  const isElsewhere = new Set([...working, ...over, ...(open ? [open] : [])].map((one) => one.source));
  const left = rows.rows.filter((row) => !isElsewhere.has(row.source));
  const failed = rows.isWhole === false ? <ReadFailed onAgain={readAgain} /> : null;
  if (working.length + over.length + left.length === 0) return failed;
  return (
    <section className="grid gap-2" aria-labelledby="removed-sources" data-testid="removed-sources">
      <h2 id="removed-sources">Removed sources</h2>
      <ul className="bg-card overflow-hidden rounded-xl border">
        {working.map((removal) => (
          <WorkingRow key={removal.source} removal={removal} show={show} />
        ))}
        {over.map(({ source, name }) => (
          <LeftRow key={source} row={settledRow(source, rows.isWhole === false)} name={name} show={show} />
        ))}
        {left.map((row) => (
          <LeftRow key={row.source} row={row} show={show} />
        ))}
      </ul>
      {failed}
    </section>
  );
}

function ReadFailed({ onAgain }: { onAgain: () => void }) {
  return (
    <p className="text-muted-foreground flex flex-wrap items-center gap-2 text-sm" data-testid="removed-sources-failed">
      Whether a removal is not finished, or was lost, could not be read.
      <Button type="button" variant="outline" size="sm" onClick={onAgain}>
        Try again
      </Button>
    </p>
  );
}
