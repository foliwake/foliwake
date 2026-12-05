// The lists of History: the view switch, the named versions and all publications.
import type { HistoryAvailability, HistoryEntry, HistoryPage, NamedVersion } from '../../api/types';
import { EVENTS, shortWhen, versionPrefix } from './format';
import type { Names, View } from './useVersions';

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

/** "Named versions" and "All publications". */
export function ViewTabs({ view, chooseView, names }: { view: View; chooseView: (next: View) => void; names: Names }) {
  const namesReady = names.state === 'done';
  return (
    <div className="mb-5 flex gap-6 border-b" role="group" aria-label="History views">
      <button
        type="button"
        className={cn(
          'text-muted-foreground aria-pressed:text-primary aria-pressed:after:bg-primary relative inline-flex',
          'cursor-pointer items-center gap-1.5 pt-2.5 pb-3 text-sm font-semibold after:absolute after:inset-x-0',
          'after:-bottom-px after:h-0.5 after:rounded',
        )}
        aria-pressed={view === 'named'}
        onClick={() => chooseView('named')}
        disabled={!namesReady}
        data-testid="view-named"
      >
        Named versions{' '}
        <span className="bg-accent text-accent-foreground rounded px-1.5 text-xs font-semibold">
          {namesReady ? names.total : '…'}
        </span>
      </button>
      <button
        type="button"
        className={cn(
          'text-muted-foreground aria-pressed:text-primary aria-pressed:after:bg-primary relative inline-flex',
          'cursor-pointer items-center gap-1.5 pt-2.5 pb-3 text-sm font-semibold after:absolute after:inset-x-0',
          'after:-bottom-px after:h-0.5 after:rounded',
        )}
        aria-pressed={view === 'all'}
        onClick={() => chooseView('all')}
        data-testid="view-all"
      >
        All publications
      </button>
    </div>
  );
}

export function NamedList({
  namedVersions,
  selectedId,
  select,
  page,
  chooseView,
  names,
  loadNames,
}: {
  namedVersions: NamedVersion[];
  selectedId: string | null;
  select: (release: string) => void;
  page: HistoryPage | null;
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
                  {page?.head === v.release ? (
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
  namesReady,
  namedVersions,
  entries,
  nameOf,
  selectedId,
  select,
  loading,
  page,
  load,
}: {
  namesReady: boolean;
  namedVersions: NamedVersion[];
  entries: HistoryEntry[];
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
      {namesReady && namedVersions.length === 0 && entries.length > 0 ? (
        <p className="text-muted-foreground mb-3 text-xs" data-testid="named-hint">
          To find a version again quickly, select it and choose <strong>Name this version</strong>.
        </p>
      ) : null}
      <ol className="grid gap-2" aria-label="Published versions" data-testid="all-list">
        {entries.map((entry) => {
          const named = nameOf.get(entry.release);
          return (
            <li key={entry.release} data-release={entry.release}>
              <button
                type="button"
                className={versionCardClass}
                aria-pressed={selectedId === entry.release}
                onClick={() => select(entry.release)}
              >
                <strong>{shortWhen(entry.liveFrom)}</strong>
                <span>
                  {versionPrefix(entry)}
                  {EVENTS[entry.event]}
                  {entry.pages.length
                    ? ` · ${entry.pages.length} page${entry.pages.length === 1 ? '' : 's'} changed`
                    : ''}
                </span>
                {named ? (
                  <span
                    className={cn(
                      'text-primary bg-accent mt-1.5 inline-flex max-w-full items-center gap-1 justify-self-start rounded border px-1.5 py-0.5',
                      'text-xs font-semibold wrap-anywhere',
                    )}
                    data-slot="named-chip"
                  >
                    <ICON.name className="size-3 shrink-0" aria-hidden="true" />
                    {named.name}
                  </span>
                ) : null}
                <span className="mt-1 flex flex-wrap gap-1.5">
                  {entry.current ? (
                    <Badge variant="good">
                      <ICON.live aria-hidden="true" />
                      Live now
                    </Badge>
                  ) : (
                    <Badge variant="neutral">Earlier version</Badge>
                  )}
                  {entry.timeQuality === 'approximate' ? <Badge variant="warning">Approximate time</Badge> : null}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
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
          className={buttonVariants({ variant: 'outline' })}
          disabled={loading}
          onClick={() => void load(page.next)}
        >
          {loading ? 'Loading…' : 'Older versions'}
        </button>
      ) : null}
    </>
  );
}
