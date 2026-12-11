// The named-field component table of a tab (convert.ts): first row "component" | <name>, each further row
// <field> | <value>, written as a ```component fence. Any other table is an error.
import type { Origin } from 'foliwake/plugin-api';

import { emitMap, put, type MapNode, type TreeBuild, type YamlLine } from './component-tree.js';
import { cellText } from './convert-cell.js';
import { emit, issue, origin, warnOnce, type Writer } from './convert-writer.js';

const FIELD_SEGMENT = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const INDEX_SEGMENT = /^[1-9][0-9]{0,3}$/;
const COMPONENT_NAME = /^[a-z][a-z0-9-]*$/;

const NOT_A_COMPONENT_MESSAGE =
  'Tables are supported only as component tables (first row: "component" | <component name>).';
const NO_NAME_MESSAGE = 'The first row must name the component in its second cell (for example hero or accordion).';
const FORMATTED_MESSAGE =
  'Formatting and links inside component tables are not carried over; component fields are plain text.';

/** A component table being read: the tree build plus whether every row was fine so far. */
interface TableRead extends TreeBuild {
  readonly state: { ok: boolean };
}

/** Converts one table of the tab body (`index` in body.content) into a component fence, or reports it. */
export function convertTable(w: Writer, table: any, index: number, startIndex: unknown, tableAt: Origin): void {
  const rows = Array.isArray(table.tableRows) ? table.tableRows : [];
  const base = `body.content[${index}] table${Number.isInteger(startIndex) ? ` (index ${startIndex})` : ''}`;
  const rowAt = (r: number, field: string | null) => origin(w, `${base} row ${r + 1}`, field);
  const first = rows[0]?.tableCells ?? [];
  const head = first.length >= 1 ? cellText(w, first[0], rowAt(0, null)) : null;
  if (!head || head.text.trim().toLowerCase() !== 'component') {
    const fix = 'Turn the table into a component table or into paragraphs and lists.';
    issue(w.errors, 'SOURCE_UNSUPPORTED', tableAt, NOT_A_COMPONENT_MESSAGE, fix);
    return;
  }
  const state = { ok: true };
  const fail = (at: Origin, message: string, fix: string) => {
    state.ok = false;
    issue(w.errors, 'SOURCE_UNSUPPORTED', at, message, fix);
  };
  const root: MapNode = { kind: 'map', entries: new Map(), row: 0 };
  const read: TableRead = { root, fail, rowAt, state };
  checkShape(read, rows);
  if (!state.ok) return;
  const nameCell = cellText(w, first[1], rowAt(0, 'component'));
  const name = nameCell.text.trim().toLowerCase();
  if (!COMPONENT_NAME.test(name) || nameCell.image) {
    fail(rowAt(0, 'component'), NO_NAME_MESSAGE, 'Write the component name in the second cell of the first row.');
    return;
  }
  const formatted = readFields(w, read, rows);
  if (formatted) warnOnce(w, `component-format-${index}`, tableAt, FORMATTED_MESSAGE);
  if (!state.ok) return;
  const yaml: YamlLine[] = [];
  if (!emitMap(read, root, '', yaml, '')) return;
  emit(w, ['```component', `name: ${name}`], rowAt(0, 'component'));
  for (const line of yaml) {
    emit(w, [line.text], rowAt(line.row, line.field));
  }
  emit(w, ['```'], rowAt(0, 'component'));
}

/** Every row must have exactly two unmerged cells. */
function checkShape(read: TableRead, rows: any[]): void {
  for (const [r, row] of rows.entries()) {
    const cells = row?.tableCells ?? [];
    const merged = cells.some(
      (c: any) => (c?.tableCellStyle?.rowSpan ?? 1) > 1 || (c?.tableCellStyle?.columnSpan ?? 1) > 1,
    );
    if (cells.length !== 2 || merged) {
      const message = `Row ${r + 1} of the component table must have exactly two unmerged cells: field name | value.`;
      read.fail(read.rowAt(r, null), message, 'Split merged cells and keep two columns.');
    }
  }
}

/** Puts the field rows (from the second row on) into the tree; whether any cell had formatting or links. */
function readFields(w: Writer, read: TableRead, rows: any[]): boolean {
  let formatted = false;
  for (let r = 1; r < rows.length; r += 1) {
    const cells = rows[r].tableCells;
    const key = cellText(w, cells[0], read.rowAt(r, null));
    const fieldName = key.text.trim();
    const value = cellText(w, cells[1], read.rowAt(r, fieldName || null));
    formatted ||= key.formatted || value.formatted;
    if (fieldName === '' && value.text.trim() === '' && !value.image) continue; // an empty row
    readField(read, r, fieldName, key.image !== null, value);
  }
  return formatted;
}

/** One field row: its name checked, its value (text or one image) put into the tree. */
function readField(
  read: TableRead,
  r: number,
  fieldName: string,
  keyHasImage: boolean,
  value: ReturnType<typeof cellText>,
): void {
  const { fail } = read;
  const at = read.rowAt(r, fieldName || null);
  if (fieldName === '') {
    fail(at, `Row ${r + 1} has a value but no field name.`, 'Write the field name in the first cell.');
    return;
  }
  const segments = fieldName.split('.');
  const named = FIELD_SEGMENT.test(segments[0] ?? '');
  if (!named || !segments.every((s) => FIELD_SEGMENT.test(s) || INDEX_SEGMENT.test(s)) || keyHasImage) {
    const message = `"${fieldName}" is not a field name: use names such as title, image.alt or items.2.answer.`;
    fail(at, message, 'Use letters for field names and numbers from 1 for list positions, separated by dots.');
    return;
  }
  if (fieldName === 'name') {
    fail(at, '"name" is reserved: the component name is given in the first row.', 'Remove this row.');
    return;
  }
  if (!value.image) {
    put(read, segments, value.text.trim(), r, false, at);
    return;
  }
  const mixed = `The value of "${fieldName}" mixes an image and text.`;
  if (segments[segments.length - 1] === 'src') {
    if (value.text.trim() !== '') fail(at, mixed, 'Keep only the image in this cell.');
    else put(read, segments, value.image.name, r, false, at);
  } else if (value.text.trim() !== '') {
    const fix =
      'Keep only the image in this cell; give alt text in the image\'s alt text or a separate "' +
      fieldName +
      '.alt" row.';
    fail(at, mixed, fix);
  } else {
    put(read, [...segments, 'src'], value.image.name, r, false, at);
    put(read, [...segments, 'alt'], value.image.alt, r, true, at);
  }
}
