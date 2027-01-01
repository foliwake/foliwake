// The documents of one collection root in a sync: kept from the base snapshot while the source lists the same
// fingerprint for them, else read, several at once when the connector allows it.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { TABLE_LIMITS, TabularError } from '@foliwake/tabular-core';

import { mapBounded } from '../shared/bounded.js';
import { type Digest, digestBytes } from '../shared/canonical.js';
import { JobFailure } from '../sources/job-errors.js';
import type { CollectionDocumentItem, ScanHandle, TableFileResult } from '../sources/plugin-api.js';
import type { ScopePlan } from '../sources/scope-plan.js';
import { operate } from '../sources/sync-job.js';
import { validateTableFileResult } from '../sources/validate-table.js';
import type { DocumentLister } from './document-listing.js';
import type { CollectionDocument } from './document-records.js';
import { decodeDocument, documentFile } from './document-snapshot.js';

/** A document as a snapshot keeps it, and as the collection reads it. */
export interface AcquiredDocument {
  input: CollectionDocument;
  bytes: Uint8Array;
  digest: Digest;
  fingerprint: string | null;
}

export interface DocumentReader extends DocumentLister {
  scan: ScanHandle;
  /** The selected snapshot, when this sync may keep parts of it (scope-plan.ts). */
  base: Pick<ScopePlan, 'baseline' | 'record'> | null;
  concurrency: number;
  /** Bytes the snapshot has room for. */
  room(): number;
}

/** The bytes the base snapshot has of a document the source lists unchanged; null: it must be read. */
async function keptBytes({ base, job }: DocumentReader, root: string, item: CollectionDocumentItem) {
  const relative = item.path.slice(root.length + 1);
  const digest = base?.baseline.manifest.collection_documents?.[root]?.[relative];
  const recorded = base?.record.documents?.[root]?.[relative];
  if (!base || digest === undefined || item.fingerprint === null || recorded !== item.fingerprint) return null;
  const file = documentFile(path.dirname(base.baseline.filesDir), digest);
  const bytes = await readFile(file).catch(() => null);
  if (bytes === null || bytes.length > job.limits.maxPageBytes || digestBytes(bytes) !== digest) return null;
  return bytes;
}

function readyBytes(reader: DocumentReader, result: TableFileResult, maxBytes: number): Uint8Array {
  const { job, scan } = reader;
  if (result.kind !== 'ready') {
    const { code, message, retryable } = result.diagnostic;
    const retryAfter = result.kind === 'error' ? result.retryAfterMs : null;
    throw new JobFailure(code, job.redact(message), 'rejected', retryAfter, retryable);
  }
  const { bytes, revision } = result;
  const isOther = scan.consistency === 'immutable-revision' && revision !== scan.revision;
  if (bytes.length > maxBytes || revision === null || isOther || job.secrets.leaks(revision))
    throw new JobFailure('SOURCE_INVALID_OUTPUT', 'a collection document has invalid bytes or revision');
  return bytes;
}

async function readBytes(reader: DocumentReader, name: string, room: number): Promise<Uint8Array> {
  const { job, session, scanId, budget } = reader;
  const maxBytes = Math.min(job.limits.maxPageBytes, room);
  const result = await operate(
    job,
    'readTableFile',
    (op) => session.call('readCollectionDocument', [{ scanId, path: name, maxBytes }, op]),
    (value) => validateTableFileResult(value, name),
    budget,
  );
  return readyBytes(reader, result, maxBytes);
}

/** The text of a document, which may hold no credential of the source. */
function inputOf({ job }: DocumentReader, bytes: Uint8Array, relative: string): CollectionDocument {
  try {
    const document = decodeDocument(bytes, relative);
    if (!job.secrets.leaks(document.markdown)) return document;
  } catch (error) {
    if (!(error instanceof TabularError)) throw error;
    throw new JobFailure(error.code, job.redact(error.message), 'rejected');
  }
  throw new JobFailure('SOURCE_INVALID_OUTPUT', 'a collection document contains a credential value');
}

/** A picture or a stray file beside the documents is refused by its name, before anything is read. */
function refuseOtherFiles(items: readonly CollectionDocumentItem[]): void {
  const other = items.find(({ path: name }) => !name.endsWith('.md'));
  if (other !== undefined)
    throw new JobFailure('INPUT_INVALID', `${other.path}: expected a Markdown document`, 'rejected');
}

/** The listed documents of `root`, in the order listed. */
export async function readDocuments(
  reader: DocumentReader,
  root: string,
  items: readonly CollectionDocumentItem[],
): Promise<AcquiredDocument[]> {
  refuseOtherFiles(items);
  let used = 0;
  const room = (): number => {
    const left = Math.min(TABLE_LIMITS.maxBytes, reader.room()) - used;
    if (left > 0) return left;
    const limit = Math.min(TABLE_LIMITS.maxBytes, reader.room());
    throw new JobFailure('SOURCE_LIMIT_EXCEEDED', `the documents of ${root} have more than ${limit} bytes`, 'rejected');
  };
  return mapBounded(items, reader.concurrency, async (item) => {
    const left = room();
    const bytes = (await keptBytes(reader, root, item)) ?? (await readBytes(reader, item.path, left));
    used += bytes.length;
    const input = inputOf(reader, bytes, item.path.slice(root.length + 1));
    return { input, bytes, digest: digestBytes(bytes), fingerprint: item.fingerprint };
  });
}
