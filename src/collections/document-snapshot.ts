// The private document bytes of a selected source snapshot, kept apart from its page and media files.
import { open } from 'node:fs/promises';
import path from 'node:path';
import { readDocumentRows, TabularError, TABLE_LIMITS } from '@foliwake/tabular-core';

import { mapBounded } from '../shared/bounded.js';
import { type Digest, digestBytes, hexOf } from '../shared/canonical.js';
import { collectDocumentRows, type CollectionDocument, type DocumentReading } from './document-records.js';

export const DOCUMENTS_DIR = 'collection-documents';
export type DocumentSnapshot = Record<string, Record<string, Digest>>;

export function documentFile(folder: string, digest: Digest) {
  return path.join(folder, DOCUMENTS_DIR, hexOf(digest));
}

export function decodeDocument(bytes: Uint8Array, relative: string): CollectionDocument {
  try {
    return { path: relative, markdown: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    throw new TabularError('INPUT_INVALID', `${relative}: the document is not UTF-8 text`);
  }
}

export function documentTable(input: readonly CollectionDocument[], reading: DocumentReading) {
  const { collection, model, readers } = reading;
  return readDocumentRows(collectDocumentRows(input, model, collection, readers), model, collection);
}

const READS_AT_ONCE = 8;

/** The bytes a snapshot keeps under `digest`, of at most `maxBytes`. */
async function keptDocument(folder: string, digest: Digest, maxBytes: number): Promise<Uint8Array> {
  const file = await open(documentFile(folder, digest), 'r');
  try {
    const { size } = await file.stat();
    if (size > maxBytes)
      throw new TabularError('COLLECTION_TOO_LARGE', 'snapshot document input exceeds the collection byte limit');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export async function readSnapshotDocuments(folder: string, files: Record<string, Digest>, reading: DocumentReading) {
  let remaining = TABLE_LIMITS.maxBytes;
  const input = await mapBounded(Object.entries(files), READS_AT_ONCE, async ([relative, digest]) => {
    const bytes = await keptDocument(folder, digest, remaining);
    if (digestBytes(bytes) !== digest)
      throw new TabularError('INPUT_INVALID', `${relative}: snapshot document digest mismatch`);
    remaining -= bytes.length;
    return decodeDocument(bytes, relative);
  });
  return documentTable(input, reading);
}
