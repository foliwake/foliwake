// Which ID columns `drive strip-ids` deletes and which it only empties. Deleting a form's first column makes Google
// re-create the content of the merged cells that start in it: text styles are normalised (harmless, text-marks.js),
// and an inline image comes back as a new inline object (seen 2026-11-21 on a Drive check copy: the page's picture
// changed). So a table that holds an inline image anywhere keeps its ID column, emptied (its ID cells' text is
// deleted, as for every table), narrowed to a sliver with the answer column widened by as much, so no merged cell
// changes width. Every other table loses the column. Pure: no I/O.
type Json = Record<string, any>;

/** The narrowest width an emptied ID column gets (points). */
export const EMPTIED_WIDTH = 6;

/** Whether a table holds an inline image in any cell (nested content too). */
export function holdsImage(table: Json): boolean {
  const walk = (content: Json[] = []): boolean =>
    content.some(
      (element) =>
        (element.paragraph?.elements ?? []).some((e: Json) => e.inlineObjectElement) ||
        (element.table?.tableRows ?? []).some((row: Json) =>
          (row.tableCells ?? []).some((cell: Json) => walk(cell.content)),
        ),
    );
  return walk([table]);
}

/** The ID-column tables split: those whose column goes, and those (with an image) whose column is only emptied. */
export function splitIdTables(tables: Map<Json, number[]>): { deleted: Map<Json, number[]>; emptied: Json[] } {
  const deleted = new Map([...tables].filter(([table]) => !holdsImage(table)));
  return { deleted, emptied: [...tables.keys()].filter((table) => !deleted.has(table)) };
}

/**
 * The width requests of an emptied ID column: column 0 to EMPTIED_WIDTH, column 1 wider by what column 0 gave up
 * (the table keeps its width). None when the widths are not fixed (nothing to keep exact).
 */
export function narrowRequests(table: Json, tabId: string | null): unknown[] {
  const columns: Json[] = table.table?.tableStyle?.tableColumnProperties ?? [];
  const [first, second] = columns.map((c) => (c?.widthType === 'FIXED_WIDTH' ? c.width?.magnitude : undefined));
  if (typeof first !== 'number' || typeof second !== 'number' || first <= EMPTIED_WIDTH) return [];
  const tableStartLocation = { index: table.startIndex as number, ...(tabId === null ? {} : { tabId }) };
  const width = (magnitude: number, index: number) => ({
    updateTableColumnProperties: {
      tableStartLocation,
      columnIndices: [index],
      tableColumnProperties: { widthType: 'FIXED_WIDTH', width: { magnitude, unit: 'PT' } },
      fields: 'widthType,width',
    },
  });
  return [width(EMPTIED_WIDTH, 0), width(second + first - EMPTIED_WIDTH, 1)];
}
