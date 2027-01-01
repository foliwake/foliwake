// The private document bytes of a selected source snapshot, kept apart from its page and media files.
import { open } from 'node:fs/promises';
import path from 'node:path';
import { type Collection, type Model, readDocumentRows, TabularError, TABLE_LIMITS } from '@foliwake/tabular-core';

import { type Digest, digestBytes, hexOf } from '../shared/canonical.js';
import { collectDocumentRows, type CollectionDocument } from './document-markdown.js';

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

export function documentTable(input: readonly CollectionDocument[], model: Model, collection: Collection) {
  return readDocumentRows(collectDocumentRows(input, model, collection), model, collection);
}

export async function readSnapshotDocuments(
  folder: string,
  files: Record<string, Digest>,
  collection: Collection,
  model: Model,
) {
  let remaining = TABLE_LIMITS.maxBytes;
  const input: CollectionDocument[] = [];
  for (const [relative, digest] of Object.entries(files)) {
    const file = await open(documentFile(folder, digest), 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > remaining) {
        throw new TabularError('COLLECTION_TOO_LARGE', 'snapshot document input exceeds the collection byte limit');
      }
      const bytes = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(bytes, { offset: 0, length: bytes.length, position: 0 });
      if (bytesRead !== bytes.length || digestBytes(bytes) !== digest) {
        throw new TabularError('INPUT_INVALID', `${relative}: snapshot document digest mismatch`);
      }
      remaining -= bytes.length;
      input.push(decodeDocument(bytes, relative));
    } finally {
      await file.close();
    }
  }
  return documentTable(input, model, collection);
}
