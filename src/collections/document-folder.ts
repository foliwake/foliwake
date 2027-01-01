import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { type Collection, type Model, readDocumentRows, TabularError, TABLE_LIMITS } from '@foliwake/tabular-core';

import { FolderNames } from '../shared/folder-names.js';
import { exactFolder } from '../sources/local-markdown/entries.js';
import { readLocalTableFile } from '../sources/local-markdown/table-files.js';
import { collectDocumentRows, type CollectionDocument } from './document-markdown.js';

async function folderEntries(folder: string) {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries
    .filter((entry) => !entry.name.startsWith('.'))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Working folders use the same exact-name, no-link and bounded reads as private table files. */
export async function readFolderDocuments(root: string, collection: Collection, model: Model) {
  const { from } = collection;
  const names = new FolderNames();
  if (!(await exactFolder({ root, names }, from.path))) {
    throw new TabularError(
      'INPUT_INVALID',
      `${from.path}: the collection root must be an existing folder without symbolic links`,
    );
  }
  const folder = path.join(root, ...from.path.split('/'));
  const input: CollectionDocument[] = [];
  let remaining = TABLE_LIMITS.maxBytes;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const records = await folderEntries(folder);
  if (records.length > TABLE_LIMITS.maxRows)
    throw new TabularError('COLLECTION_TOO_LARGE', `${from.path}: too many record folders`);
  for (const record of records) {
    if (!record.isDirectory())
      throw new TabularError('INPUT_INVALID', `${from.path}/${record.name}: expected a record folder`);
    const files = await folderEntries(path.join(folder, record.name));
    if (!files.length)
      throw new TabularError('INPUT_INVALID', `${from.path}/${record.name}: the record folder has no documents`);
    if (files.length > from.documents!.languages.length) {
      throw new TabularError('INPUT_INVALID', `${from.path}/${record.name}: more documents than configured languages`);
    }
    for (const file of files) {
      const relative = `${record.name}/${file.name}`;
      const name = `${from.path}/${relative}`;
      if (!file.isFile() || !file.name.endsWith('.md'))
        throw new TabularError('INPUT_INVALID', `${name}: expected a Markdown document`);
      const result = await readLocalTableFile(
        from.source,
        root,
        { scanId: 'read', path: name, maxBytes: remaining },
        [name],
        names,
      );
      if (result.kind !== 'ready') throw new TabularError('INPUT_INVALID', result.diagnostic.message);
      remaining -= result.bytes.length;
      try {
        input.push({ path: relative, markdown: decoder.decode(result.bytes) });
      } catch {
        throw new TabularError('INPUT_INVALID', `${name}: the document is not UTF-8 text`);
      }
    }
  }
  return readDocumentRows(collectDocumentRows(input, model, collection), model, collection);
}
