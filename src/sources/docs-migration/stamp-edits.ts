// `foliwake drive stamp-ids`: the edits that make the visible IDs of a document uploaded before 2026-11-20
// invisible (owner: authors never see or type `{#…}`), planned from documents.get and the reader's slots.
//   1. Every slide heading or answer whose ID the reader took from visible text gets a named range with that ID
//      (stamp.ts), and the visible text goes: the `{#id}` at the end of a heading or answer, or the ID cell of an
//      answer row `ID | answer | mark`. One batchUpdate: the ranges first (on the original indexes), then the
//      deletions from the end of the document backwards, so no deletion moves an index a later request uses.
//   2. Then the emptied first column of each such block form is deleted (a second batchUpdate; the answer text
//      cell gets the form's accent bar and the width the new forms have).
// Each step can be applied to a copy of the document (simulate…), so the page it compiles to is checked before
// anything is written. Pure: no I/O.
import { FORM_COLUMNS, formCellStyle } from './layout.js';
import { type IdSlot, type NamedRangeRequest, rangeRequest } from './stamp.js';

type Json = Record<string, any>;

/** Where a paragraph is: its element, and when it is in a table, the table, the row, the cell. */
interface Located {
  element: Json;
  table: Json | null;
  rowIndex: number;
  cells: Json[];
  cellIndex: number;
}

/** Text to delete, [startIndex, endIndex): the visible ID of slot number `slot`, in an ID cell (`cell`) or not. */
export interface IdDeletion {
  startIndex: number;
  endIndex: number;
  slot: number;
  cell: boolean;
}

export interface IdEdits {
  ranges: NamedRangeRequest[];
  deletes: IdDeletion[];
  /** why the document cannot be changed safely (nothing is planned then) */
  problem: string | null;
}

const ID_CELL = /^\{?#?([A-Za-z][A-Za-z0-9_-]{0,63})\}?$/;

/** Every paragraph of the body by its end index. */
export function locate(content: readonly Json[]): Map<number, Located> {
  const out = new Map<number, Located>();
  const walk = (
    items: readonly Json[],
    table: Json | null,
    rowIndex: number,
    cells: Json[],
    cellIndex: number,
  ): void => {
    for (const element of items) {
      if (element.paragraph && Number.isInteger(element.endIndex))
        out.set(element.endIndex, { element, table, rowIndex, cells, cellIndex });
      const rows: Json[] = element.table?.tableRows ?? [];
      rows.forEach((row, r) =>
        (row.tableCells ?? []).forEach((cell: Json, c: number) =>
          walk(cell.content ?? [], element, r, row.tableCells, c),
        ),
      );
    }
  };
  walk(content, null, -1, [], -1);
  return out;
}

/** The text of a paragraph without its line end; an image or other element counts one unit, as Docs counts. */
function textOf(element: Json): string {
  const runs: Json[] = element.paragraph?.elements ?? [];
  return runs
    .map((run) => (typeof run.textRun?.content === 'string' ? run.textRun.content : '￼'))
    .join('')
    .replace(/\n$/, '');
}

const suffixOf = (id: string): RegExp => new RegExp(`[ \\t\\u000b]*\\{#${id}\\}[ \\t\\u000b]*$`);

/** The edits for the slots whose IDs are visible text. */
export function idEdits(content: readonly Json[], slots: readonly IdSlot[], tabId: string | null): IdEdits {
  const where = locate(content);
  const plan: IdEdits = { ranges: [], deletes: [], problem: null };
  for (const [i, slot] of slots.entries()) {
    if (slot.from !== 'text' || slot.id === null) continue;
    const found = slot.end === null ? undefined : where.get(slot.end);
    const deletion = found ? visibleText(found, slot.id, i) : null;
    if (!found || deletion === null) {
      const what = slot.kind === 'slide' ? 'slide heading' : 'answer';
      return {
        ranges: [],
        deletes: [],
        problem: `the visible {#${slot.id}} of a ${what} was not found where the reader saw it`,
      };
    }
    plan.ranges.push(rangeRequest(slot.kind, slot.id, slot.end as number, tabId));
    plan.deletes.push(...deletion);
  }
  plan.deletes.sort((a, b) => b.startIndex - a.startIndex);
  return plan;
}

/** The text that shows the ID: a `{#id}` ending the paragraph, else the ID cell of its answer row; null: none. */
function visibleText(found: Located, id: string, slot: number): IdDeletion[] | null {
  const text = textOf(found.element);
  const match = suffixOf(id).exec(text);
  const start = found.element.startIndex as number;
  if (match) return [{ startIndex: start + match.index, endIndex: start + text.length, slot, cell: false }];
  if (found.cells.length !== 3 || found.cellIndex !== 1) return null;
  const shown = (found.cells[0]?.content ?? []).filter((p: Json) => p.paragraph && textOf(p).trim() !== '');
  if (shown.length !== 1 || ID_CELL.exec(textOf(shown[0]).trim())?.[1] !== id) return null;
  return [{ startIndex: shown[0].startIndex, endIndex: shown[0].endIndex - 1, slot, cell: true }];
}

/** The requests of the first step, in the order they must run. */
export const idRequests = (plan: IdEdits): unknown[] => [
  ...plan.ranges,
  ...plan.deletes.map(deleteRequest),
];

/** The request that deletes one visible ID. */
export const deleteRequest = ({ startIndex, endIndex }: IdDeletion): unknown => ({
  deleteContentRange: { range: { startIndex, endIndex } },
});

/** A copy of the document after the first step (indexes left as they were: the reader finds ranges by them). */
export function simulateIds(document: Json, plan: IdEdits): Json {
  const copy = structuredClone(document);
  const tab = copy.tabs?.[0]?.documentTab ?? copy;
  const where = locate(tab.body?.content ?? []);
  for (const range of plan.deletes) {
    const found = [...where.values()].find(
      (l) => l.element.startIndex <= range.startIndex && range.endIndex < l.element.endIndex,
    );
    if (found) cut(found.element, range.startIndex, range.endIndex);
  }
  const named = (tab.namedRanges ??= {});
  for (const { createNamedRange } of plan.ranges) {
    const group = (named[createNamedRange.name] ??= { name: createNamedRange.name, namedRanges: [] });
    group.namedRanges.push({
      namedRangeId: 'kix.simulated',
      name: createNamedRange.name,
      ranges: [createNamedRange.range],
    });
  }
  return copy;
}

/** Removes [from, to) from a paragraph's text runs (positions counted from the paragraph's start). */
function cut(element: Json, from: number, to: number): void {
  let at = element.startIndex as number;
  for (const run of element.paragraph.elements as Json[]) {
    const length = typeof run.textRun?.content === 'string' ? run.textRun.content.length : 1;
    const [a, b] = [Math.max(from, at) - at, Math.min(to, at + length) - at];
    if (run.textRun && b > a)
      run.textRun = { ...run.textRun, content: run.textRun.content.slice(0, a) + run.textRun.content.slice(b) };
    at += length;
  }
  element.paragraph.elements = element.paragraph.elements.filter(
    (run: Json) => !run.textRun || run.textRun.content !== '',
  );
}

/** The block forms whose answers are rows `ID | answer | mark`, by the answers' slots: table → its answer rows. */
export function idColumnTables(content: readonly Json[], slots: readonly IdSlot[]): Map<Json, number[]> {
  const where = locate(content);
  const out = new Map<Json, number[]>();
  for (const slot of slots) {
    const found = slot.kind === 'opt' && slot.end !== null ? where.get(slot.end) : undefined;
    if (!found?.table || found.cells.length !== 3 || found.cellIndex !== 1) continue;
    out.set(found.table, [...(out.get(found.table) ?? []), found.rowIndex]);
  }
  return out;
}

/** Whether a table's ID cells are all empty (the first step is done), so its first column may go. */
export function idCellsEmpty(table: Json, rows: readonly number[]): boolean {
  return rows.every((r) =>
    (table.table.tableRows[r]?.tableCells[0]?.content ?? []).every(
      (p: Json) => !p.paragraph || textOf(p).trim() === '',
    ),
  );
}

/** The second step: per table (last first), delete the first column, widen the answer column, give it the bar. */
export function columnRequests(tables: Map<Json, number[]>, tabId: string | null): unknown[] {
  const tab = tabId === null ? {} : { tabId };
  const ordered = [...tables].sort(([a], [b]) => b.startIndex - a.startIndex);
  return ordered.flatMap(([table, rows]) => {
    const tableStartLocation = { index: table.startIndex as number, ...tab };
    const borderLeft = formCellStyle(true).borderLeft;
    const bars = rows.map((rowIndex) => ({
      updateTableCellStyle: {
        tableRange: { tableCellLocation: { tableStartLocation, rowIndex, columnIndex: 0 }, rowSpan: 1, columnSpan: 1 },
        tableCellStyle: { borderLeft },
        fields: 'borderLeft',
      },
    }));
    const width = { widthType: 'FIXED_WIDTH', width: { magnitude: FORM_COLUMNS[0], unit: 'PT' } };
    return [
      { deleteTableColumn: { tableCellLocation: { tableStartLocation, rowIndex: rows[0], columnIndex: 0 } } },
      {
        updateTableColumnProperties: {
          tableStartLocation,
          columnIndices: [0],
          tableColumnProperties: width,
          fields: 'widthType,width',
        },
      },
      ...bars,
    ];
  });
}

/** A copy of the document after the second step: answer rows lose their first cell, merged rows span one less. */
export function simulateColumns(document: Json, slots: readonly IdSlot[]): Json {
  const copy = structuredClone(document);
  const content = (copy.tabs?.[0]?.documentTab ?? copy).body?.content ?? [];
  for (const [table] of idColumnTables(content, slots)) {
    for (const row of table.table.tableRows as Json[]) {
      const first = row.tableCells[0];
      const span = first?.tableCellStyle?.columnSpan ?? 1;
      if (span > 1) {
        first.tableCellStyle.columnSpan = span - 1;
        row.tableCells.pop();
      } else if (row.tableCells.length === 3) row.tableCells.shift();
    }
    table.table.columns -= 1;
  }
  return copy;
}
