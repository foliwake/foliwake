// The drawing: cards in three columns with the lines between them, on a canvas that pans and zooms (@xyflow/react,
// read only). Places come from layout.ts. A selected card keeps its neighbours and dims the rest.
import '@xyflow/react/dist/base.css';

import { Controls, type Edge, type Node, type NodeProps, ReactFlow, type Viewport } from '@xyflow/react';
import { useMemo, useRef } from 'react';

import { type DrawnGraph, around } from './drawn-graph';
import { type CardNode, GraphCard } from './GraphCard';
import { COLUMN_TITLES } from './graph-text';
import { CARD_HEIGHT, CARD_WIDTH, COLUMN_X, HEAD_HEIGHT, layoutColumns } from './layout';
import './graph-canvas.css';

type HeadNode = Node<{ title: string }, 'head'>;

const ColumnHead = ({ data }: NodeProps<HeadNode>) => (
  <span className="text-muted-foreground text-xs font-medium">{data.title}</span>
);

const NODE_TYPES = { card: GraphCard, head: ColumnHead };

/** Above this many cards only the ones in view are in the page. */
const DRAW_ALL_UP_TO = 300;

const HEADS: HeadNode[] = COLUMN_TITLES.map((title, column) => ({
  id: `head:${column}`,
  type: 'head',
  data: { title },
  position: { x: COLUMN_X[column]!, y: 0 },
  width: CARD_WIDTH,
  height: HEAD_HEIGHT - 12,
  selectable: false,
}));

function cardNodes(drawn: DrawnGraph, selected: string | null, onOpen: (id: string) => void): CardNode[] {
  const places = layoutColumns(drawn);
  const near = around(drawn.lines, selected).cards;
  return drawn.cards.map((card) => ({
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

function lineEdges({ lines }: DrawnGraph, selected: string | null): Edge[] {
  const near = around(lines, selected).lines;
  return lines.map(({ id, from, to, removed }) => {
    const className = [removed && 'graph-line-removed', near.has(id) && 'graph-line-near'].filter(Boolean).join(' ');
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
  const nodes = useMemo(() => [...HEADS, ...cardNodes(drawn, selected, onSelect)], [drawn, selected, onSelect]);
  const edges = useMemo(() => lineEdges(drawn, selected), [drawn, selected]);
  return (
    <div
      ref={frame}
      className="storage-graph size-full"
      role="group"
      aria-label="Storage graph"
      data-testid="graph-canvas"
    >
      <ReactFlow<HeadNode | CardNode>
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onInit={(flow) => void flow.setViewport(firstView(frame.current?.clientWidth ?? WIDTH))}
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
        onlyRenderVisibleElements={drawn.cards.length > DRAW_ALL_UP_TO}
      >
        <Controls showInteractive={false} fitViewOptions={{ padding: 0.06 }} />
      </ReactFlow>
    </div>
  );
}
