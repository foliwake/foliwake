// The controls over the storage graph: live or preview, older and newer versions, the comparison with the version
// before, only problems, and reading the storage again. Each choice but "Only problems" is in the address.
import { ChevronLeft, ChevronRight } from 'lucide-react';

import type { GraphChannel, GraphRelease, StorageGraph } from '../../api/storage-graph-types';
import type { GraphRoute } from '../../graph-route';
import { EVENTS, shortWhen } from '../history/format';

import { ICON } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';

export interface GraphToolbarProps {
  route: GraphRoute;
  graph: StorageGraph | null;
  loading: boolean;
  problems: number;
  onlyProblems: boolean;
  setOnlyProblems: (on: boolean) => void;
  go: (route: GraphRoute) => void;
  refresh: () => void;
}

const CHANNELS: Record<GraphChannel, string> = { live: 'Live', preview: 'Preview' };

function Channels({ route, go }: Pick<GraphToolbarProps, 'route' | 'go'>) {
  return (
    <span className="bg-card inline-flex rounded-md border p-0.5" role="group" aria-label="Which release">
      {(Object.keys(CHANNELS) as GraphChannel[]).map((channel) => (
        <button
          key={channel}
          type="button"
          aria-pressed={route.channel === channel}
          className={cn(
            'min-h-8 cursor-pointer rounded-sm px-3 text-sm font-medium outline-none pointer-coarse:min-h-11',
            'focus-visible:ring-ring/50 focus-visible:ring-[3px]',
            route.channel === channel ? 'bg-accent text-accent-foreground' : 'hover:bg-muted',
          )}
          onClick={() => go({ ...route, channel, at: null })}
        >
          {CHANNELS[channel]}
        </button>
      ))}
    </span>
  );
}

const isEvent = (kind: string | null): kind is keyof typeof EVENTS => kind !== null && Object.hasOwn(EVENTS, kind);

/** «Live now · 24 Dec 2026, 10:12», «Earlier version · 2 Dec 2026, 09:30»; the preview says when it was made. */
function releaseLine(channel: GraphChannel, release: GraphRelease): string {
  const when = release.committedAt ?? release.createdAt;
  const what = channel === 'preview' ? 'The current preview' : release.current ? 'Live now' : 'Earlier version';
  return when === null ? what : `${what} · ${shortWhen(when)}`;
}

function Versions({ route, graph, loading, go }: GraphToolbarProps) {
  const release = graph?.release ?? null;
  const step = (at: string | null | undefined) => at && go({ ...route, at });
  const { parent, child } = graph?.history ?? { parent: null, child: null };
  const unread = loading ? 'Reading…' : 'No version read';
  const event = release !== null && route.channel === 'live' && isEvent(release.kind) ? EVENTS[release.kind] : null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label="Version">
      {route.channel === 'live' ? (
        <Button variant="outline" size="sm" disabled={!parent || loading} onClick={() => step(parent)}>
          <ChevronLeft aria-hidden="true" />
          Older
        </Button>
      ) : null}
      <span
        className="min-w-0 px-1 text-sm max-sm:order-first max-sm:basis-full max-sm:px-0"
        aria-live="polite"
        data-testid="graph-release"
      >
        <span className="block font-medium">{release ? releaseLine(route.channel, release) : unread}</span>
        {event ? <span className="text-muted-foreground block text-xs">{event}</span> : null}
      </span>
      {route.channel === 'live' ? (
        <Button variant="outline" size="sm" disabled={!child || loading} onClick={() => step(child)}>
          Newer
          <ChevronRight aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}

function Toggle(props: { label: string; checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="flex min-h-8 cursor-pointer items-center gap-2 text-sm pointer-coarse:min-h-11">
      <Checkbox
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      {props.label}
    </label>
  );
}

export function GraphToolbar(props: GraphToolbarProps) {
  const { route, problems, onlyProblems, setOnlyProblems, loading, go, refresh } = props;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-3 max-sm:gap-y-2" data-testid="graph-toolbar">
      <Channels route={route} go={go} />
      <Versions {...props} />
      <span className="flex flex-wrap items-center gap-x-5 gap-y-1 max-sm:gap-y-0">
        <Toggle
          label="Compare with the version before"
          checked={route.diff}
          onChange={(diff) => go({ ...route, diff })}
        />
        <Toggle
          label={problems > 0 ? `Only problems (${problems})` : 'Only problems'}
          checked={onlyProblems}
          onChange={setOnlyProblems}
        />
      </span>
      <Button variant="outline" size="sm" className="lg:ml-auto" disabled={loading} onClick={refresh}>
        <ICON.reload aria-hidden="true" />
        Check again
      </Button>
    </div>
  );
}
