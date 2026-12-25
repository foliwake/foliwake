// The drawing: cards in three columns with the lines between them, on a canvas that pans and zooms (@xyflow/react,
// read only). Places come from layout.ts. A selected card keeps its neighbours and dims the rest. Every card is in the
// page, in the order it is read, so Tab goes through all of them; one that gets the focus is moved into view.
import '@xyflow/react/dist/base.css';

import {
  Controls,
  type Edge,
  type Node,
  type NodeProps,
  ReactFlow,
  type ReactFlowInstance,
  type Viewport,
} from '@xyflow/react';
import { type FocusEvent, useMemo, useRef } from 'react';

import { type Card, type DrawnGraph, around } from './drawn-graph';
import { type CardNode, GraphCard } from './GraphCard';
import { COLUMN_TITLES } from './graph-text';
import { CARD_HEIGHT, CARD_WIDTH, COLUMN_X, HEAD_HEIGHT, type Place, layoutColumns, viewWith } from './layout';
import './graph-canvas.css';

type HeadNode = Node<{ title: string }, 'head'>;

const ColumnHead = ({ data }: NodeProps<HeadNode>) => (
  <span className="text-muted-foreground text-xs font-medium">{data.title}</span>
);

const NODE_TYPES = { card: GraphCard, head: ColumnHead };

const HEADS: HeadNode[] = COLUMN_TITLES.map((title, column) => ({
  id: `head:${column}`,
  type: 'head',
  data: { title },
  position: { x: COLUMN_X[column]!, y: 0 },
  width: CARD_WIDTH,
  height: HEAD_HEIGHT - 12,
  selectable: false,
}));

type Places = ReadonlyMap<string, Place>;

/** Column by column, from the top: the order of Tab. */
const inReadingOrder = (cards: readonly Card[], places: Places): Card[] =>
  [...cards].sort((a, b) => a.column - b.column || places.get(a.id)!.y - places.get(b.id)!.y);

function cardNodes(
  drawn: DrawnGraph,
  places: Places,
  selected: string | null,
  onOpen: (id: string) => void,
): CardNode[] {
  const near = around(drawn.lines, selected).cards;
  return inReadingOrder(drawn.cards, places).map((card) => ({
    id: card.id,
    type: 'card',
    position: places.get(card.id)!,
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
    selected: card.id === selected,
    data: {
      card,
      near: near.has(card.id),
      dimmed: selected !== null && card.id !== selected && !near.has(card.id),
      onOpen,
    },
  }));
}

function lineEdges({ cards, lines }: DrawnGraph, selected: string | null): Edge[] {
  const near = around(lines, selected).lines;
  const changed = new Set(cards.filter((card) => card.change === 'added').map((card) => card.id));
  return lines.map(({ id, from, to, change }) => {
    // A line to an added card says nothing its badge does not; one between cards that stayed is the change itself.
    const isNew = change === 'added' && !changed.has(from) && !changed.has(to);
    const classes = [
      change === 'removed' && 'graph-line-removed',
      isNew && 'graph-line-added',
      near.has(id) && 'graph-line-near',
    ];
    const className = classes.filter(Boolean).join(' ');
    return { id, source: from, target: to, className, zIndex: near.has(id) ? 1 : 0 };
  });
}

const MARGIN = 20;
const MIN_READABLE = 0.92;
const WIDTH = COLUMN_X[2]! + CARD_WIDTH;

/** The first view: the three columns as wide as the canvas, but never too small to read; from the top. */
function firstView(width: number): Viewport {
  const zoom = Math.max(MIN_READABLE, Math.min(1, (width - 2 * MARGIN) / WIDTH));
  return { x: Math.max(MARGIN, (width - WIDTH * zoom) / 2), y: MARGIN, zoom };
}

export interface GraphCanvasProps {
  drawn: DrawnGraph;
  selected: string | null;
  onSelect: (id: string | null) => void;
}

export function GraphCanvas({ drawn, selected, onSelect }: GraphCanvasProps) {
  const frame = useRef<HTMLDivElement>(null);
  const flow = useRef<ReactFlowInstance<HeadNode | CardNode>>(null);
  const places = useMemo(() => layoutColumns(drawn), [drawn]);
  const nodes = useMemo(
    () => [...HEADS, ...cardNodes(drawn, places, selected, onSelect)],
    [drawn, places, selected, onSelect],
  );
  const edges = useMemo(() => lineEdges(drawn, selected), [drawn, selected]);
  const start = (instance: ReactFlowInstance<HeadNode | CardNode>) => {
    flow.current = instance;
    void instance.setViewport(firstView(frame.current?.clientWidth ?? WIDTH));
  };
  /** A card reached with the keyboard may stand outside the canvas. */
  const showFocused = ({ target }: FocusEvent<HTMLElement>) => {
    const place = places.get(target.dataset.card ?? '');
    if (place === undefined || !flow.current || !frame.current || !target.matches(':focus-visible')) return;
    const { clientWidth: width, clientHeight: height } = frame.current;
    void flow.current.setViewport(viewWith(flow.current.getViewport(), place, { width, height }));
  };
  return (
    <div
      ref={frame}
      onFocus={showFocused}
      className="storage-graph size-full"
      role="group"
      aria-label="Storage graph"
      data-testid="graph-canvas"
    >
      <ReactFlow<HeadNode | CardNode>
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onInit={start}
        onPaneClick={() => onSelect(null)}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        elementsSelectable={false}
        deleteKeyCode={null}
        zoomOnScroll={false}
        panOnScroll
        preventScrolling={false}
        minZoom={0.2}
        maxZoom={1.5}
      >
        <Controls showInteractive={false} fitViewOptions={{ padding: 0.06 }} />
      </ReactFlow>
    </div>
  );
}
