// Where the cards of the storage graph stand: three columns, each ordered so that lines cross little (two sweeps of
// the barycenter rule: a card stands near the middle of what it is joined to; ties keep the kind order). Pure.
import type { Card, DrawnGraph, Line } from './drawn-graph';

export const CARD_WIDTH = 232;
export const CARD_HEIGHT = 76;
const COLUMN_GAP = 56;
const ROW_GAP = 14;
export const HEAD_HEIGHT = 36;

export interface Place {
  x: number;
  y: number;
}

export const COLUMN_X = [0, 1, 2].map((column) => column * (CARD_WIDTH + COLUMN_GAP));

const mean = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;

/** The cards of a column by the mean row of what they are joined to on one side; a card without any keeps its row. */
function reorder(
  column: Card[],
  lines: readonly Line[],
  side: 'from' | 'to',
  rows: ReadonlyMap<string, number>,
): Card[] {
  const own = side === 'from' ? 'to' : 'from';
  const weight = (card: Card, row: number): number => {
    const joined = lines.filter((line) => line[own] === card.id).map((line) => rows.get(line[side]));
    const known = joined.filter((value): value is number => value !== undefined);
    return known.length === 0 ? row : mean(known);
  };
  const weighed = column.map((card, row) => ({ card, row, weight: weight(card, row) }));
  return weighed.sort((a, b) => a.weight - b.weight || a.row - b.row).map(({ card }) => card);
}

/** Rows as a share of their column's height, so columns of different length compare. */
function rowsOf(column: readonly Card[]): Map<string, number> {
  return new Map(column.map((card, row) => [card.id, (row + 0.5) / column.length]));
}

/** The place of every card, by ID. The same graph always gives the same places. */
export function layoutColumns({ cards, lines }: DrawnGraph): Map<string, Place> {
  const columns = [0, 1, 2].map((column) => cards.filter((card) => card.column === column));
  for (let sweep = 0; sweep < 2; sweep += 1) {
    for (const column of [1, 2])
      columns[column] = reorder(columns[column]!, lines, 'from', rowsOf(columns[column - 1]!));
    if (sweep === 0) columns[1] = reorder(columns[1]!, lines, 'to', rowsOf(columns[2]!));
  }
  const places = new Map<string, Place>();
  columns.forEach((column, index) => {
    column.forEach((card, row) => {
      places.set(card.id, { x: COLUMN_X[index]!, y: HEAD_HEIGHT + row * (CARD_HEIGHT + ROW_GAP) });
    });
  });
  return places;
}

/** What the canvas shows: the drawing moved by `x`, `y` and scaled by `zoom`. */
export interface View {
  x: number;
  y: number;
  zoom: number;
}

/** The shift that puts `start`..`end` inside `length` with a margin; 0 when it is inside. The start wins. */
function shiftInto(start: number, end: number, length: number, margin: number): number {
  if (start < margin) return margin - start;
  return end > length - margin ? Math.max(length - margin - end, margin - start) : 0;
}

const VIEW_MARGIN = 16;

/** The view that shows the whole card at `place`, moved no further than it takes; the same view when it does. */
export function viewWith(view: View, place: Place, canvas: { width: number; height: number }): View {
  const left = place.x * view.zoom + view.x;
  const top = place.y * view.zoom + view.y;
  const dx = shiftInto(left, left + CARD_WIDTH * view.zoom, canvas.width, VIEW_MARGIN);
  const dy = shiftInto(top, top + CARD_HEIGHT * view.zoom, canvas.height, VIEW_MARGIN);
  return dx === 0 && dy === 0 ? view : { x: view.x + dx, y: view.y + dy, zoom: view.zoom };
}
