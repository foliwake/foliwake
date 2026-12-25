// The storage graph of a few pages (default export: loaded when it is opened, site-screens.tsx): what they use in
// storage, whether it is there, and why it is kept. Read only. The picture, and beside it the selected card.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';

import { ApiError } from '../../api/client';
import type { StorageGraph } from '../../api/storage-graph-types';
import { useApp } from '../../app-context';
import type { GraphRoute } from '../../graph-route';
import { graphHash, siteHash } from '../../routes';
import { shortWhen } from '../history/format';
import { plural } from '../shared';
import { type DrawnGraph, drawnGraph, isProblem, onlyProblems, usesOf } from './drawn-graph';
import { GraphCanvas } from './GraphCanvas';
import { GraphPanel, type GraphPanelProps, panelTitle } from './GraphPanel';
import { GraphToolbar } from './GraphToolbar';
import { noticesOf } from './graph-text';
import { useStorageGraph } from './use-storage-graph';

import { Drawer } from '@/components/drawer';
import { EmptyState } from '@/components/empty-state';
import { PageHeader } from '@/components/page-header';
import { Spinner } from '@/components/spinner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { linkClass } from '@/lib/classes';
import { cn } from '@/lib/utils';

const WIDE = '(min-width: 1024px)';

/** Whether the panel stands beside the canvas. */
function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
  useEffect(() => {
    const query = window.matchMedia(WIDE);
    const onChange = () => setWide(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return wide;
}

function Notices({ graph }: { graph: StorageGraph }) {
  const notices = noticesOf(graph);
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" className="mb-4" role="status" data-testid="graph-notices">
      <TriangleAlert aria-hidden="true" />
      <AlertDescription>
        {notices.map(({ text }) => (
          <p key={text}>{text}</p>
        ))}
      </AlertDescription>
    </Alert>
  );
}

function ReadFailed({ error, retry }: { error: Error; retry: () => void }) {
  const code = error instanceof ApiError ? error.code : 'ERROR';
  return (
    <Alert variant="destructive" className="mb-4" role="alert" data-testid="graph-error" data-code={code}>
      <TriangleAlert aria-hidden="true" />
      <AlertDescription>
        <p>{error.message}</p>
        <Button variant="outline" size="sm" onClick={retry}>
          Try again
        </Button>
      </AlertDescription>
    </Alert>
  );
}

/** What was read, for whoever wants to know how sure the picture is. */
function ReadFacts({ graph }: { graph: StorageGraph }) {
  const { used } = graph.budget;
  const { completed } = graph.coverage.presence;
  const facts = [
    `Read ${shortWhen(graph.observedAt)}`,
    `${plural(completed, 'file')} checked`,
    `${plural(used.records, 'record')} read`,
    used.timeMs < 100 ? 'under 0.1 s' : `${(used.timeMs / 1000).toFixed(1)} s`,
  ];
  return (
    <p className="text-muted-foreground mt-3 text-xs" data-testid="graph-facts">
      {facts.join(' · ')}. Only names, sizes and records were read, never the files themselves.
    </p>
  );
}

function canvasContent(drawn: DrawnGraph, narrowed: boolean, canvas: ReactNode): ReactNode {
  if (drawn.cards.length > 0) return canvas;
  if (narrowed) {
    return (
      <EmptyState tone="ok" testId="graph-no-problems" className="h-full content-center">
        No problems in what was checked.
      </EmptyState>
    );
  }
  return (
    <EmptyState testId="graph-empty" className="h-full content-center">
      There is nothing to draw for this version.
    </EmptyState>
  );
}

interface PanelPlaceProps {
  /** Null: no card is selected. */
  panel: GraphPanelProps | null;
  wide: boolean;
  onClose: () => void;
}

function PanelPlace({ panel, wide, onClose }: PanelPlaceProps) {
  if (!wide) {
    if (panel === null) return null;
    return (
      <Drawer title={panelTitle(panel.card)} onClose={onClose} testId="graph-drawer">
        <GraphPanel {...panel} />
      </Drawer>
    );
  }
  return (
    <aside className="bg-card overflow-y-auto border-l p-5" aria-label="Selected" data-testid="graph-aside">
      {panel === null ? (
        <p className="text-muted-foreground text-sm">Select a card to see its storage keys and why it is kept.</p>
      ) : (
        <>
          <h2 className="mb-2 wrap-anywhere">{panelTitle(panel.card)}</h2>
          <GraphPanel {...panel} />
        </>
      )}
    </aside>
  );
}

const SHEET = cn(
  'bg-background relative grid h-[max(30rem,calc(100dvh-20rem))] overflow-hidden rounded-xl border',
  'lg:grid-cols-[minmax(0,1fr)_19rem]',
);

const READING = cn(
  'bg-card absolute top-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-2 rounded-md border',
  'px-3 py-1.5 text-sm',
);

const introOf = (pages: number): string =>
  `What ${plural(pages, 'page')} ${pages === 1 ? 'uses' : 'use'} in storage. Nothing here changes anything.`;

export default function StorageGraphScreen({ siteId, graph: route }: { siteId: string; graph: GraphRoute }) {
  const { navigate } = useApp();
  const { graph, loading, error, refresh } = useStorageGraph(siteId, route);
  const [narrowed, setNarrowed] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const wide = useWide();
  const whole = useMemo(() => (graph === null ? null : drawnGraph(graph)), [graph]);
  const drawn = useMemo(() => (whole !== null && narrowed ? onlyProblems(whole) : whole), [whole, narrowed]);
  const go = useCallback((next: GraphRoute) => navigate(graphHash(siteId, next)), [navigate, siteId]);
  const problems = whole?.cards.filter((card) => isProblem(card.state) && card.change !== 'removed').length ?? 0;
  const card = drawn?.cards.find((one) => one.id === selected) ?? null;
  const uses = drawn !== null && card?.kind === 'page' ? usesOf(drawn, card.id) : null;
  const panel = graph === null || card === null ? null : { card, graph, uses, onSelect: setSelected };

  return (
    <>
      <p className="mb-2 text-sm">
        <a className={linkClass} href={siteHash(siteId)}>
          ← Pages
        </a>
      </p>
      <PageHeader title="Storage graph" description={introOf(route.pages.length)} />
      <GraphToolbar
        route={route}
        graph={graph}
        loading={loading}
        problems={problems}
        onlyProblems={narrowed}
        setOnlyProblems={setNarrowed}
        go={go}
        refresh={refresh}
      />
      {error ? <ReadFailed error={error} retry={refresh} /> : null}
      {graph ? <Notices graph={graph} /> : null}
      <div className={SHEET} data-testid="graph-sheet" aria-busy={loading}>
        <div className="relative min-h-0 min-w-0">
          {drawn
            ? canvasContent(
                drawn,
                narrowed,
                <GraphCanvas drawn={drawn} selected={card?.id ?? null} onSelect={setSelected} />,
              )
            : null}
          {loading ? (
            <p className={READING} role="status">
              <Spinner className="size-4" />
              Reading the storage…
            </p>
          ) : null}
        </div>
        {graph ? <PanelPlace panel={panel} wide={wide} onClose={() => setSelected(null)} /> : null}
      </div>
      {graph ? <ReadFacts graph={graph} /> : null}
    </>
  );
}
