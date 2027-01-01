// Private document acquisition runs before snapshot selection and uses the same scan as the pages.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type Collection,
  type Model,
  derive,
  isRelativeFilePath,
  TabularError,
  TABLE_LIMITS,
} from '@foliwake/tabular-core';

import { type Digest, digestBytes } from '../shared/canonical.js';
import type { CheckedSession } from '../sources/checked-session.js';
import { JobFailure } from '../sources/job-errors.js';
import type { ScanHandle, SourceDiagnostic } from '../sources/plugin-api.js';
import { diag, type JobContext, operate } from '../sources/sync-job.js';
import type { Checked } from '../sources/validate.js';
import { validateTableFileResult } from '../sources/validate-table.js';
import type { CollectionDocument } from './document-markdown.js';
import { documentRootOf } from './document-roots.js';
import {
  decodeDocument,
  documentFile,
  DOCUMENTS_DIR,
  type DocumentSnapshot,
  documentTable,
} from './document-snapshot.js';
import type { CollectionConfigs } from './requests.js';
import type { SnapshotBudget } from './table-read.js';

interface Definition {
  collection: Collection;
  model: Model;
  optional: boolean;
}
export interface DocumentSyncPlan {
  roots: ReadonlyMap<string, Definition[]>;
  rootOf: (relative: string) => string | null;
}

export function planDocumentSync(configs: CollectionConfigs, source: string): DocumentSyncPlan | undefined {
  const roots = new Map<string, Definition[]>();
  const sources = [
    { site: configs.live, optional: false },
    { site: configs.workingDocuments, optional: !!configs.live },
    { site: configs.waiting, optional: true },
    { site: configs.prepared, optional: true },
  ];
  for (const { site, optional } of sources) {
    if (!site) continue;
    for (const collection of site.collections.values()) {
      const { from } = collection;
      if (from.source !== source || !from.documents) continue;
      const definitions = roots.get(from.path) ?? [];
      definitions.push({ collection, model: site.models.get(collection.model)!, optional });
      roots.set(from.path, definitions);
    }
  }
  const paths = [...roots.keys()].sort();
  const rootOf = documentRootOf(paths);
  for (const root of paths) {
    if (documentRootOf(paths.filter((other) => other !== root))(root) !== null) {
      throw new JobFailure(
        'COLLECTION_CONFIG_INVALID',
        'document collection roots overlap or differ only by case',
        'rejected',
      );
    }
  }
  return roots.size ? { roots, rootOf } : undefined;
}

function listing(value: unknown, root: string, max: number): Checked<string[]> {
  if (!Array.isArray(value) || value.length > max)
    return { ok: false, problem: 'invalid or oversized collection document listing' };
  const seen = new Set<string>();
  for (const name of value) {
    if (
      typeof name !== 'string' ||
      !name.startsWith(`${root}/`) ||
      !isRelativeFilePath(name) ||
      name.split('/').some((part) => part.startsWith('.')) ||
      seen.has(name)
    ) {
      return { ok: false, problem: 'collection document listing has an invalid, repeated or outside path' };
    }
    seen.add(name);
  }
  return { ok: true, value: [...seen].sort() };
}

export interface DocumentsOutcome {
  files: DocumentSnapshot;
  diagnostics: SourceDiagnostic[];
  bytes: number;
}

export async function acquireDocuments(
  job: JobContext,
  session: CheckedSession,
  scan: ScanHandle,
  tmp: string,
  budget: SnapshotBudget,
  pages: readonly unknown[],
): Promise<DocumentsOutcome | null> {
  const plan = job.documents;
  if (!plan) return null;
  const files: DocumentSnapshot = Object.create(null);
  const written = new Set<Digest>();
  const diagnostics: SourceDiagnostic[] = [];
  let bytes = 0;
  let count = pages.length;
  for (const [root, definitions] of plan.roots) {
    const names = await operate(
      job,
      'list',
      (op) => session.call('listCollectionDocuments', [scan.scanId, root, op]),
      (value) => listing(value, root, job.limits.maxItems - count),
    );
    count += names.length;
    let rootBytes = 0;
    const input: CollectionDocument[] = [];
    const digests: Record<string, Digest> = Object.create(null);
    for (const name of names) {
      if (job.secrets.leaks(name))
        throw new JobFailure('SOURCE_INVALID_OUTPUT', 'a collection document path contains a credential value');
      const maxBytes = Math.min(
        job.limits.maxPageBytes,
        TABLE_LIMITS.maxBytes - rootBytes,
        budget.max - budget.used() - bytes,
      );
      if (maxBytes <= 0)
        throw new JobFailure('SOURCE_LIMIT_EXCEEDED', 'the collection documents exceed the sync budget');
      const acquired = await readCollectionInput(job, session, scan, name, maxBytes);
      rootBytes += acquired.length;
      const relative = name.slice(root.length + 1);
      const document = decodeDocument(acquired, relative);
      if (job.secrets.leaks(document.markdown))
        throw new JobFailure('SOURCE_INVALID_OUTPUT', 'a collection document contains a credential value');
      input.push(document);
      const digest = digestBytes(acquired);
      digests[relative] = digest;
      if (!written.has(digest)) {
        await mkdir(path.join(tmp, DOCUMENTS_DIR), { recursive: true });
        await writeFile(documentFile(tmp, digest), acquired);
        written.add(digest);
        bytes += acquired.length;
      }
    }
    files[root] = digests;
    for (const { collection, model, optional } of definitions) {
      try {
        const version = derive(documentTable(input, model, collection), model, collection, {
          signal: job.controller.signal,
        });
        await job.options.collectionVersions?.(version);
      } catch (error) {
        if (!(error instanceof TabularError)) throw error;
        const message = job.redact(`collection "${collection.name}": ${error.message}`);
        if (!optional) throw new JobFailure(error.code, message, 'rejected');
        diagnostics.push(diag(job.source, 'sync', error.code, message, { severity: 'warning' }));
      }
    }
  }
  return { files, diagnostics, bytes };
}

/** The exact bytes of one listed document, after checking its result against the scan. */
async function readCollectionInput(
  job: JobContext,
  session: CheckedSession,
  scan: ScanHandle,
  name: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const request = { scanId: scan.scanId, path: name, maxBytes };
  const result = await operate(
    job,
    'readTableFile',
    (op) => session.call('readCollectionDocument', [request, op]),
    (value) => validateTableFileResult(value, name),
  );
  if (result.kind !== 'ready') {
    const retryAfter = result.kind === 'error' ? result.retryAfterMs : null;
    const reported = result.diagnostic;
    throw new JobFailure(reported.code, job.redact(reported.message), 'rejected', retryAfter, reported.retryable);
  }
  if (
    result.bytes.length > maxBytes ||
    result.revision === null ||
    job.secrets.leaks(result.revision) ||
    (scan.consistency === 'immutable-revision' && result.revision !== scan.revision)
  ) {
    throw new JobFailure('SOURCE_INVALID_OUTPUT', 'a collection document has invalid bytes or revision');
  }
  return result.bytes;
}
