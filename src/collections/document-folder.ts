// The documents of a collection in a working folder, read where they are.
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { type Collection, TabularError, TABLE_LIMITS } from '@foliwake/tabular-core';

import { mapBounded } from '../shared/bounded.js';
import { FolderNames } from '../shared/folder-names.js';
import { exactFolder } from '../sources/local-markdown/entries.js';
import { readLocalTableFile } from '../sources/local-markdown/table-files.js';
import type { CollectionDocument, DocumentReading } from './document-records.js';
import { decodeDocument, documentTable } from './document-snapshot.js';

const READS_AT_ONCE = 8;

const invalid = (message: string) => new TabularError('INPUT_INVALID', message);

async function folderEntries(folder: string) {
  const entries = await readdir(folder, { withFileTypes: true });
  const shown = entries.filter((entry) => !entry.name.startsWith('.'));
  return shown.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The documents of one record folder, `<record>/<file>`. */
async function recordDocuments(folder: string, record: string, { from }: Collection): Promise<string[]> {
  const name = `${from.path}/${record}`;
  const files = await folderEntries(path.join(folder, record));
  if (files.length === 0) throw invalid(`${name}: the record folder has no documents`);
  const other = files.find((file) => !file.isFile() || !file.name.endsWith('.md'));
  if (other) throw invalid(`${name}/${other.name}: expected a Markdown document`);
  if (files.length > from.documents!.languages.length)
    throw invalid(`${name}: more documents than configured languages`);
  return files.map((file) => `${record}/${file.name}`);
}

/** Every document below the root, in the order of the record folders. */
async function listFolder(root: string, collection: Collection): Promise<string[]> {
  const { path: from } = collection.from;
  const folder = path.join(root, ...from.split('/'));
  const records = await folderEntries(folder);
  if (records.length > TABLE_LIMITS.maxRows)
    throw new TabularError('COLLECTION_TOO_LARGE', `${from}: more than ${TABLE_LIMITS.maxRows} record folders`);
  const other = records.find((record) => !record.isDirectory());
  if (other) throw invalid(`${from}/${other.name}: expected a record folder`);
  const listed = await mapBounded(records, READS_AT_ONCE, ({ name }) => recordDocuments(folder, name, collection));
  return listed.flat();
}

/** Working folders use the same exact-name, no-link and bounded reads as private table files. */
export async function readFolderDocuments(root: string, reading: DocumentReading) {
  const { collection } = reading;
  const { from } = collection;
  const names = new FolderNames();
  if (!(await exactFolder({ root, names }, from.path)))
    throw invalid(`${from.path}: the collection root must be an existing folder without symbolic links`);
  let remaining = TABLE_LIMITS.maxBytes;
  const read = async (relative: string): Promise<CollectionDocument> => {
    const name = `${from.path}/${relative}`;
    const request = { scanId: 'read', path: name, maxBytes: remaining };
    const result = await readLocalTableFile(from.source, root, request, [name], names);
    if (result.kind !== 'ready') throw invalid(result.diagnostic.message);
    remaining -= result.bytes.length;
    return decodeDocument(result.bytes, relative);
  };
  const documents = await mapBounded(await listFolder(root, collection), READS_AT_ONCE, read);
  return documentTable(documents, reading);
}
