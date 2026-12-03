// Google drops inline text styles when `drive strip-ids` deletes the ID column of a block form: the merged cells
// whose first cell is in that column (caption, prompt, explanation rows) come back with bold and italic gone,
// whether true or false (seen on a Drive check copy, 2026-11-21: «слева и справа» lost its bold; colour and font
// size stayed). So right after a table's column requests, in the same batch, an updateTextStyle per run of those
// cells puts back the style fields that carry meaning: the ones that are on (bold, italic, underline,
// strikethrough, small caps, a raised or lowered baseline, a link, a font). A field that is off is the default,
// so it needs nothing. The ranges are those of the local model (docs-requests.ts) at that point of the batch:
// the table's own edits and the column are done, nothing before the table is changed yet. Pure: no I/O.
import { applyStep, bodyStart, reindex } from './docs-requests.js';

type Json = Record<string, any>;

/** Style fields restored when set (`false`, `NONE` and empty are the defaults and are left alone). */
const RESTORED = [
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'smallCaps',
  'baselineOffset',
  'link',
  'weightedFontFamily',
] as const;

/** A run's style to restore: its fields that are on (null: nothing to restore). */
function onFields(style: Json | undefined): Json | null {
  const on = RESTORED.filter((field) => {
    const value = style?.[field];
    return value !== undefined && value !== false && value !== 'NONE' && value !== 'BASELINE_OFFSET_UNSPECIFIED';
  });
  return on.length === 0 ? null : Object.fromEntries(on.map((field) => [field, style?.[field]]));
}

const bodyOf = (document: Json): Json[] => (document.tabs?.[0]?.documentTab ?? document).body?.content ?? [];

/** The requests with updateTextStyle requests added after each table's column requests. */
export function withStyleRestores(document: Json, requests: readonly unknown[], tabId: string | null): unknown[] {
  const content = bodyOf(structuredClone(document));
  const out: unknown[] = [];
  let saved: { table: number; styles: RowStyles } | null = null;
  for (const [i, request] of requests.entries()) {
    const deleting = (request as Json).deleteTableColumn;
    if (deleting) saved = { table: tableStart(deleting), styles: mergedStyles(content, tableStart(deleting)) };
    applyStep(content, request);
    out.push(request);
    if (saved !== null && !sameTable(requests[i + 1], saved.table)) {
      out.push(...restoreRequests(content, saved.table, saved.styles, tabId));
      saved = null;
    }
  }
  return out;
}

const tableStart = (value: Json): number => value.tableCellLocation.tableStartLocation.index;

/** Whether a request is one of the column requests of the table at `start` (column width, cell style). */
function sameTable(request: unknown, start: number): boolean {
  const value = request as Json | undefined;
  const location =
    value?.updateTableColumnProperties?.tableStartLocation ??
    value?.updateTableCellStyle?.tableRange?.tableCellLocation?.tableStartLocation;
  return location?.index === start;
}

/** row → the styles of the runs of its merged first cell, in order (null: nothing to restore for that run). */
type RowStyles = Map<number, Array<Json | null>>;

function mergedStyles(content: Json[], start: number): RowStyles {
  reindex(content, bodyStart(content));
  const out: RowStyles = new Map();
  for (const [r, row] of tableAt(content, start).tableRows.entries()) {
    const first = row.tableCells?.[0];
    if ((first?.tableCellStyle?.columnSpan ?? 1) < 2) continue;
    out.set(
      r,
      runsOf(first).map((run) => onFields(run.textRun.textStyle)),
    );
  }
  return out;
}

function restoreRequests(content: Json[], start: number, styles: RowStyles, tabId: string | null): unknown[] {
  reindex(content, bodyStart(content));
  const rows: Json[] = tableAt(content, start).tableRows;
  const tab = tabId === null ? {} : { tabId };
  return [...styles].flatMap(([r, wanted]) =>
    runsOf(rows[r]?.tableCells?.[0]).flatMap((run, k) => {
      const textStyle = wanted[k];
      if (!textStyle) return [];
      const range = { startIndex: run.startIndex, endIndex: run.endIndex, ...tab };
      return [{ updateTextStyle: { range, textStyle, fields: Object.keys(textStyle).join(',') } }];
    }),
  );
}

/** The text runs of a cell, paragraph after paragraph. */
const runsOf = (cell: Json | undefined): Json[] =>
  (cell?.content ?? []).flatMap((p: Json) => (p.paragraph?.elements ?? []).filter((e: Json) => e.textRun));

function tableAt(content: Json[], start: number): Json {
  const table = content.find((e) => e.table && e.startIndex === start);
  if (!table) throw new Error(`no table starts at index ${start}`);
  return table.table;
}
