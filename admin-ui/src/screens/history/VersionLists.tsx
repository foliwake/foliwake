// The lists of History: the view switch, the named versions and all publications.
import type { HistoryAvailability, HistoryEntry, HistoryPage, NamedVersion } from '../../api/types';
import { shortWhen } from './format';
import type { Names, View } from './useVersions';
import { type Generations, isLive } from './version-text';
import { VersionThread } from './VersionThread';

import { ICON } from '@/components/icons';
import { EmptyState } from '@/components/empty-state';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { panelClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

export function Availability({ result }: { result: HistoryAvailability | 'checking' | { error: string } | undefined }) {
  if (!result) return <Badge variant="neutral">Not checked</Badge>;
  if (result === 'checking') return <Badge variant="neutral">Checking…</Badge>;
  if ('error' in result) return <Badge variant="danger">{result.error}</Badge>;
  const label =
    result.state === 'available'
      ? 'All files available'
      : result.state === 'partially_unavailable'
        ? `Partially unavailable (${result.problems.length})`
        : 'Unavailable';
  return (
    <span
      title={
        result.problems.map((p) => `${p.problem}: ${p.object}`).join('\n') ||
        `${result.objects} objects verified at ${result.checkedAt}`
      }
    >
      <Badge
        variant={
          result.state === 'available' ? 'good' : result.state === 'partially_unavailable' ? 'warning' : 'danger'
        }
      >
        {label}
      </Badge>
    </span>
  );
}

/** A version in the lists (pressed: the selected one). */
const versionCardClass = cn(
  'bg-card hover:border-primary/50 grid w-full cursor-pointer gap-0.5 rounded-lg border px-3.5 py-3 text-left',
  'text-xs aria-pressed:border-primary/60 aria-pressed:bg-accent [&_strong]:text-sm',
);

/** A quiet filter above the thread: every version, or only the named ones. */
const filterClass = cn(
  'text-muted-foreground inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[0.8125rem]',
  'font-medium hover:text-foreground aria-pressed:bg-card aria-pressed:text-foreground',
  'aria-pressed:shadow-[0_0_0_1px_var(--border)]',
  'disabled:cursor-not-allowed disabled:opacity-50 max-md:min-h-11',
);

export function ViewTabs({ view, chooseView, names }: { view: View; chooseView: (next: View) => void; names: Names }) {
  const namesReady = names.state === 'done';
  return (
    <div className="bg-muted/60 flex w-fit gap-1 rounded-lg p-1" role="group" aria-label="Show versions">
      <button
        type="button"
        className={filterClass}
        aria-pressed={view === 'all'}
        onClick={() => chooseView('all')}
        data-testid="view-all"
      >
        All versions
      </button>
      <button
        type="button"
        className={filterClass}
        aria-pressed={view === 'named'}
        onClick={() => chooseView('named')}
        disabled={!namesReady}
        data-testid="view-named"
      >
        <ICON.name className="size-3.5" aria-hidden="true" />
        Named <span className="tabular-nums">{namesReady ? names.total : '…'}</span>
      </button>
    </div>
  );
}

export function NamedList({
  namedVersions,
  entries,
  selectedId,
  select,
  chooseView,
  names,
  loadNames,
}: {
  namedVersions: NamedVersion[];
  /** The publications read so far, for which of them is live. */
  entries: HistoryEntry[];
  selectedId: string | null;
  select: (release: string) => void;
  chooseView: (next: View) => void;
  names: Names;
  loadNames: (cursor: string | null) => Promise<NamedVersion[] | null>;
}) {
  return (
    <>
      <h2 className="sr-only">Named versions</h2>
      {namedVersions.length ? (
        <ol className="grid gap-2" aria-label="Named versions" data-testid="named-list">
          {namedVersions.map((v) => (
            <li key={v.release} data-release={v.release}>
              <button
                type="button"
                className={cn(versionCardClass, '[&_strong]:text-base')}
                aria-pressed={selectedId === v.release}
                onClick={() => select(v.release)}
              >
                <strong className="wrap-anywhere" data-slot="version-name">
                  {v.name}
                </strong>
                <span>Published {shortWhen(v.liveFrom)}</span>
                <span className="mt-1 flex flex-wrap gap-1.5">
                  {entries.some((entry) => entry.release === v.release && isLive(entry)) ? (
                    <Badge variant="good">
                      <ICON.live aria-hidden="true" />
                      Live now
                    </Badge>
                  ) : null}
                  {v.timeQuality === 'approximate' ? <Badge variant="warning">Approximate time</Badge> : null}
                </span>
              </button>
            </li>
          ))}
        </ol>
      ) : (
        <section
          className={cn(panelClass, '[&_h3]:text-base [&_p]:text-muted-foreground [&_p]:max-w-[54ch]')}
          data-testid="named-empty"
        >
          <h3>Give important versions a name</h3>
          <p>
            Name a published website, for example “Before the redesign”, so it is easy to find again. Every publication
            remains under All publications.
          </p>
          <button type="button" className={buttonVariants()} onClick={() => chooseView('all')}>
            Show all publications
          </button>
        </section>
      )}
      {names.state === 'done' && names.next ? (
        <button
          type="button"
          className={buttonVariants({ variant: 'outline' })}
          onClick={() => void loadNames(names.next)}
        >
          More named versions
        </button>
      ) : null}
    </>
  );
}

export function AllList({
  entries,
  generations,
  nameOf,
  selectedId,
  select,
  loading,
  page,
  load,
}: {
  entries: HistoryEntry[];
  generations: Generations;
  nameOf: Map<string, NamedVersion>;
  selectedId: string | null;
  select: (release: string) => void;
  loading: boolean;
  page: HistoryPage | null;
  load: (cursor: string | null) => Promise<void>;
}) {
  return (
    <>
      <h2 className="sr-only">Published versions</h2>
      {entries.length > 0 ? (
        <VersionThread
          entries={entries}
          generations={generations}
          nameOf={nameOf}
          selectedId={selectedId}
          select={select}
        />
      ) : null}
      {!loading && page && entries.length === 0 ? (
        <EmptyState icon={ICON.live} tone="quiet">
          Nothing has been published yet.
        </EmptyState>
      ) : null}
      {page?.incomplete ? (
        <div className="bg-warning-surface rounded-lg p-3 text-sm" role="alert" data-testid="history-incomplete">
          {page.incomplete}
        </div>
      ) : null}
      {page?.next ? (
        <button
          type="button"
          className={cn(buttonVariants({ variant: 'outline' }), 'w-fit')}
          disabled={loading}
          onClick={() => void load(page.next)}
        >
          {loading ? 'Loading…' : 'Older versions'}
        </button>
      ) : null}
    </>
  );
}
