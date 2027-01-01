// The history thread: every published version on one vertical register line, newest first. Each version
// has its mark (the live one inked done green with a double-ruled LIVE tag, code releases in process cyan),
// its serif number, what it did and when. A row is a button: it selects the version for the panel.
import type { HistoryEntry, NamedVersion } from '../../api/types';
import { type Generations, dayTime, isCodeVersion, versionSubtitle, versionTitle } from './version-text';

import { ICON } from '@/components/icons';
import { RegisterMark } from '@/components/proof-marks';
import { cn } from '@/lib/utils';

/** The double-ruled LIVE tag of the live version. */
export function LiveTag({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'text-success border-success inline-flex items-center rounded-[3px] border-[1.5px] px-1.5',
        'text-[0.6875rem] leading-[1.4] font-bold tracking-[0.1em] uppercase',
        'shadow-[inset_0_0_0_1.5px_var(--card),inset_0_0_0_2.5px_var(--success)]',
        className,
      )}
    >
      Live
    </span>
  );
}

/** «v8» in the serif numerals of the strip; the time when the number is not known. */
function VersionNumber({ entry }: { entry: HistoryEntry }) {
  if (entry.generation === null) return <span />;
  return (
    <span className="font-display text-[1.375rem] leading-none tracking-[-0.02em] tabular-nums">
      <span className="text-muted-foreground text-[0.8em]" aria-hidden="true">
        v
      </span>
      <span className="sr-only">Version </span>
      {entry.generation}
      <span className="sr-only">,</span>
    </span>
  );
}

/** The thread: from the first row's mark down, to the last row's mark. */
const threadLine = cn(
  'bg-input absolute top-0 bottom-0 left-[13px] w-0.5',
  'group-first/row:top-1/2 group-last/row:bottom-1/2',
);

function Thread({ entry }: { entry: HistoryEntry }) {
  const isLive = entry.current && !entry.isEmpty;
  const tone = isLive ? 'text-success' : isCodeVersion(entry) ? 'text-process' : 'text-muted-foreground';
  const fill = isLive ? 'var(--info-surface)' : 'var(--card)';
  return (
    <span className="relative w-7 self-stretch" aria-hidden="true" data-slot="thread">
      <span className={threadLine} />
      <RegisterMark className={cn('absolute top-1/2 left-0 -mt-3.5', tone)} fill={fill} />
    </span>
  );
}

function What({ entry, generations, named }: { entry: HistoryEntry; generations: Generations; named?: NamedVersion }) {
  const code = isCodeVersion(entry);
  const rollback = entry.event === 'rollback_full';
  const sub = versionSubtitle(entry, generations);
  return (
    <span className="grid min-w-0 gap-px">
      <strong className={cn('font-semibold', code && 'text-process')} data-slot="version-title">
        {rollback ? <ICON.rollback className="text-muted-foreground mr-1 inline size-3.5" aria-hidden="true" /> : null}
        {versionTitle(entry, generations)}
      </strong>
      {sub ? <span className="text-muted-foreground text-[0.8125rem] wrap-anywhere">{sub}</span> : null}
      {named ? (
        <span
          className="text-primary inline-flex items-center gap-1 text-xs font-semibold wrap-anywhere"
          data-slot="named-chip"
        >
          <ICON.name className="size-3 shrink-0" aria-hidden="true" />
          {named.name}
        </span>
      ) : null}
    </span>
  );
}

const rowClass = cn(
  'bg-card hover:bg-accent/45 relative grid min-h-14 w-full cursor-pointer grid-cols-[28px_2.75rem_minmax(0,1fr)_auto]',
  'items-center gap-x-3 px-4 text-left max-md:min-h-15 max-md:grid-cols-[28px_2.25rem_minmax(0,1fr)_auto] max-md:px-3',
  'aria-pressed:bg-accent/80 aria-pressed:after:border-primary/55 aria-pressed:after:pointer-events-none',
  'aria-pressed:after:absolute aria-pressed:after:inset-0 aria-pressed:after:border-[1.5px]',
  'aria-pressed:after:content-[""]',
  'focus-visible:ring-ring/50 outline-none focus-visible:ring-[3px] focus-visible:ring-inset',
);

const whenClass =
  'text-muted-foreground grid justify-items-end gap-0.5 text-[0.8125rem] whitespace-nowrap max-md:text-xs';

export function VersionThread({
  entries,
  generations,
  nameOf,
  selectedId,
  select,
}: {
  entries: HistoryEntry[];
  generations: Generations;
  nameOf: Map<string, NamedVersion>;
  selectedId: string | null;
  select: (release: string) => void;
}) {
  return (
    <ol
      className="bg-card overflow-hidden rounded-xl border py-1.5"
      aria-label="Published versions"
      data-testid="all-list"
    >
      {entries.map((entry) => (
        <li
          key={entry.release}
          data-release={entry.release}
          className="group/row not-first:border-t"
          data-live={(entry.current && !entry.isEmpty) || undefined}
        >
          <button
            type="button"
            className={rowClass}
            aria-pressed={selectedId === entry.release}
            onClick={() => select(entry.release)}
          >
            <Thread entry={entry} />
            <VersionNumber entry={entry} />
            <What entry={entry} generations={generations} named={nameOf.get(entry.release)} />
            <span className={whenClass}>
              {entry.current && !entry.isEmpty ? <LiveTag /> : null}
              {entry.current && !entry.isEmpty ? <span className="sr-only">, live now,</span> : null}
              <span>{dayTime(entry.liveFrom)}</span>
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}
