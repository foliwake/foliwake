// A fake Google Docs document for `drive to-docs` and `drive stamp-ids` tests: documents.get answers it with the
// indexes Docs gives (body from 1, or from 0 under a leading section break, which has no startIndex; a section
// break one unit; a table, row and cell one index each, the table one more at its end) and its
// named ranges; documents.batchUpdate applies createNamedRange, deleteContentRange (inside one paragraph),
// insertText (inside one paragraph), updateTextStyle, deleteTableColumn, updateTableColumnProperties and
// updateTableCellStyle, refuses a stale requiredRevisionId with 400 and moves the
// revision on. A named range stays with its paragraph when text before it is deleted (as Google keeps it).
// TEST-ONLY: the index arithmetic is the documented one, not checked against a real document here.

export class FakeDoc {
  constructor(document) {
    this.document = structuredClone(document);
    this.revision = 1;
    /** paragraph element → [name, offset from the paragraph's end][] */
    this.ranges = new Map();
    this.requests = [];
    this.refuse = null;
  }

  get content() {
    return this.document.tabs[0].documentTab.body.content;
  }

  /** The documents.get answer. */
  json() {
    reindex(this.content, bodyStart(this.content));
    const copy = structuredClone(this.document);
    copy.revisionId = `rev${this.revision}`;
    const namedRanges = {};
    for (const [element, names] of this.ranges) {
      for (const [name, back] of names) {
        const range = { startIndex: element.endIndex - back - 1, endIndex: element.endIndex - back, tabId: 't.0' };
        namedRanges[name] ??= { name, namedRanges: [] };
        namedRanges[name].namedRanges.push({
          namedRangeId: `kix.r${Object.keys(namedRanges).length}`,
          name,
          ranges: [range],
        });
      }
    }
    copy.tabs[0].documentTab.namedRanges = namedRanges;
    return copy;
  }

  /** documents.batchUpdate: a Response. */
  batchUpdate(body) {
    if (body.writeControl?.requiredRevisionId !== `rev${this.revision}`) {
      return Response.json(
        { error: { message: 'The required revision ID does not match the latest revision.' } },
        { status: 400 },
      );
    }
    if (this.refuse && body.requests.some((r) => this.refuse in r))
      return Response.json({ error: { message: `${this.refuse} refused` } }, { status: 400 });
    for (const request of body.requests) {
      reindex(this.content, bodyStart(this.content));
      this.requests.push(request);
      this.apply(request);
    }
    this.revision += 1;
    return Response.json({ writeControl: { requiredRevisionId: `rev${this.revision}` } });
  }

  apply(request) {
    const [kind, value] = Object.entries(request)[0];
    if (kind === 'createNamedRange') {
      const element = paragraphAt(this.content, value.range.startIndex);
      if (!this.ranges.has(element)) this.ranges.set(element, []);
      this.ranges.get(element).push([value.name, element.endIndex - value.range.endIndex]);
    } else if (kind === 'deleteContentRange')
      cut(paragraphAt(this.content, value.range.startIndex), value.range.startIndex, value.range.endIndex);
    else if (kind === 'insertText') insert(paragraphAt(this.content, value.location.index), value.location.index, value.text);
    else if (kind === 'updateTextStyle') styleText(this.content, value);
    else if (kind === 'deleteTableColumn')
      deleteColumn(
        tableAt(this.content, value.tableCellLocation.tableStartLocation.index),
        value.tableCellLocation.columnIndex,
      );
    else if (kind === 'updateTableColumnProperties') {
      const table = tableAt(this.content, value.tableStartLocation.index).table;
      for (const i of value.columnIndices) table.tableStyle.tableColumnProperties[i] = value.tableColumnProperties;
    } else if (kind === 'updateTableCellStyle') {
      const { tableStartLocation, rowIndex, columnIndex } = value.tableRange.tableCellLocation;
      const cell = tableAt(this.content, tableStartLocation.index).table.tableRows[rowIndex].tableCells[columnIndex];
      cell.tableCellStyle = { ...cell.tableCellStyle, ...value.tableCellStyle };
    } else throw new Error(`fake Docs: unsupported request ${kind}`);
  }
}

const bodyStart = (content) => (content[0]?.sectionBreak ? 0 : 1);

function reindex(content, start) {
  let at = start;
  for (const element of content) {
    if (at === 0) delete element.startIndex;
    else element.startIndex = at;
    if (element.sectionBreak) at += 1;
    else if (element.paragraph) {
      let run = at;
      for (const e of element.paragraph.elements) {
        e.startIndex = run;
        run += e.textRun ? e.textRun.content.length : 1;
        e.endIndex = run;
      }
      at = run;
    } else {
      at += 1;
      for (const row of element.table.tableRows) {
        row.startIndex = at;
        at += 1;
        for (const cell of row.tableCells) {
          cell.startIndex = at;
          at = reindex(cell.content, at + 1);
          cell.endIndex = at;
        }
        row.endIndex = at;
      }
      at += 1;
    }
    element.endIndex = at;
  }
  return at;
}

function* paragraphs(content) {
  for (const element of content) {
    if (element.paragraph) yield element;
    else
      for (const row of element.table?.tableRows ?? [])
        for (const cell of row.tableCells) yield* paragraphs(cell.content);
  }
}

function paragraphAt(content, index) {
  for (const element of paragraphs(content))
    if (element.startIndex <= index && index < element.endIndex) return element;
  throw new Error(`fake Docs: no paragraph at ${index}`);
}

function tableAt(content, index) {
  const table = content.find((e) => e.table && e.startIndex === index);
  if (!table) throw new Error(`fake Docs: no table starts at ${index}`);
  return table;
}

function cut(element, from, to) {
  if (to >= element.endIndex) throw new Error('fake Docs: a deletion may not take the line end of a paragraph');
  for (const e of element.paragraph.elements) {
    if (!e.textRun) continue;
    const a = Math.max(from, e.startIndex) - e.startIndex;
    const b = Math.min(to, e.endIndex) - e.startIndex;
    if (b > a) e.textRun = { ...e.textRun, content: e.textRun.content.slice(0, a) + e.textRun.content.slice(b) };
  }
  element.paragraph.elements = element.paragraph.elements.filter((e) => !e.textRun || e.textRun.content !== '');
}

function insert(element, index, text) {
  if (index >= element.endIndex) throw new Error('fake Docs: text may not go after the line end of a paragraph');
  const run = element.paragraph.elements.find((e) => e.textRun && e.startIndex <= index && index < e.endIndex);
  if (!run) throw new Error(`fake Docs: no text run at ${index}`);
  const at = index - run.startIndex;
  run.textRun = { ...run.textRun, content: run.textRun.content.slice(0, at) + text + run.textRun.content.slice(at) };
}

/** updateTextStyle: the named fields set on the runs of the range (runs split where the range cuts them). */
function styleText(content, { range, textStyle, fields }) {
  for (const element of paragraphs(content)) {
    if (element.endIndex <= range.startIndex || element.startIndex >= range.endIndex) continue;
    element.paragraph.elements = element.paragraph.elements.flatMap((e) => split(e, range));
    for (const e of element.paragraph.elements) {
      if (!e.textRun || e.startIndex < range.startIndex || e.endIndex > range.endIndex) continue;
      const style = { ...e.textRun.textStyle };
      for (const field of fields.split(',')) style[field] = textStyle[field];
      e.textRun = { ...e.textRun, textStyle: style };
    }
  }
}

function split(e, { startIndex, endIndex }) {
  if (!e.textRun) return [e];
  const cuts = [startIndex, endIndex].filter((i) => i > e.startIndex && i < e.endIndex);
  const bounds = [e.startIndex, ...cuts, e.endIndex];
  return bounds.slice(0, -1).map((from, i) => ({
    ...e,
    startIndex: from,
    endIndex: bounds[i + 1],
    textRun: { ...e.textRun, content: e.textRun.content.slice(from - e.startIndex, bounds[i + 1] - e.startIndex) },
  }));
}

/** Deletes a column; a merged cell that spans it spans one column less (assumed: not verified on Google). */
function deleteColumn(element, column) {
  const table = element.table;
  for (const row of table.tableRows) {
    const span = row.tableCells[0]?.tableCellStyle?.columnSpan ?? 1;
    if (span > 1) {
      row.tableCells[0].tableCellStyle.columnSpan = span - 1;
      row.tableCells.splice(row.tableCells.length - 1, 1);
    } else row.tableCells.splice(column, 1);
  }
  table.columns -= 1;
  table.tableStyle?.tableColumnProperties?.splice(column, 1);
}
