// Marks of closed blocks in the texts of collections, on a site with `readers` (reader-access.md §2). A collection has
// no text for some readers only: what is public in it is public for everybody. So its author, who wrote a mark to close
// a text, is told, by the rule for pages that a source made of a document: access-signs.ts decides what is a mark.
//
// A document is read whole, as it was written. A table is read where its values become public, like credentials (P6).
import type { Collection, Model, PublicTexts, RawTable } from '@foliwake/tabular-core';
import { publicTexts, versionPublicTexts } from '@foliwake/tabular-core';
import type { ReadersSetting } from '@foliwake/release-formats/readers-setting';
import type { Root } from 'mdast';

import { accessSigns } from '../content/access-signs.js';
import { documentTexts, type WrittenText } from '../content/written-text.js';
import { CollectionProblem } from './collection-problem.js';

/** The setting of the code that reads a collection; null: its site has no closed blocks, and nothing is looked for. */
export type CodeReaders = ReadersSetting | null;

const MARK = 'the mark of a closed block, `{access=…}`, or what looks like one';
const WAY_OUT = 'A collection cannot close a text for some readers: remove the mark, or make the field private';

/** The line of a text's first mark; null: it has none. A mark in code counts: nothing could show a warning. */
function markedLine(text: WrittenText, { right }: ReadersSetting): number | null {
  return accessSigns(text, right)[0]?.position.line ?? null;
}

/** The line of the first mark in the front matter, which begins at `start`. */
function markedFrontMatterLine(value: string, start: number, readers: ReadersSetting): number | null {
  const line = markedLine({ text: value, code: [], position: null }, readers);
  return line === null ? null : start + line;
}

/** The line where the first text of a document with a mark begins; of the front matter, the line of the mark. */
export function markedDocumentLine(tree: Root, readers: ReadersSetting): number | null {
  const [head] = tree.children;
  if (head?.type === 'yaml') {
    const line = markedFrontMatterLine(head.value, head.position!.start.line, readers);
    if (line !== null) return line;
  }
  for (const text of documentTexts(tree)) {
    const line = markedLine(text, readers);
    if (line !== null) return line;
  }
  return null;
}

/** Refuses a document at a line; `field`: the one its text is for, null when it is for none. */
export function refuseMarkedDocument(file: string, line: number, field: string | null): never {
  const what = field === null ? 'a text that is no field' : `field ${field}`;
  const wayOut = 'A document of a collection cannot close a text for some readers: remove the mark';
  throw new CollectionProblem('ACCESS_UNSUPPORTED', `${file}:${line}: ${what} has ${MARK}. ${wayOut}`);
}

function refuseMarked(rows: readonly PublicTexts[], where: string, readers: ReadersSetting): void {
  const hasMark = (text: string) => markedLine({ text, code: [], position: null }, readers) !== null;
  const marked = rows.find(({ texts }) => texts.some(hasMark));
  if (marked === undefined) return;
  const place = `${where} row ${marked.at}, field "${marked.field}"`;
  throw new CollectionProblem('ACCESS_UNSUPPORTED', `${place} has ${MARK}. ${WAY_OUT}`);
}

/** Refuses a table with a mark in a public field, before anything shows its values; also in a row that is left out. */
export function refuseMarkedTable(table: RawTable, model: Model, collection: Collection, readers: CodeReaders): void {
  if (!readers) return;
  const { source, path } = collection.from;
  refuseMarked(publicTexts(table, model, collection, path), `${source}:${path}`, readers);
}

/** The same for the rows of a stored version, which a reviewed publication shows without its table. */
export function refuseMarkedVersion(
  id: string,
  rows: readonly Record<string, unknown>[],
  model: Model,
  readers: CodeReaders,
): void {
  if (readers) refuseMarked(versionPublicTexts(rows, model), `version ${id}`, readers);
}
