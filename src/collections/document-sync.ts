// Private document acquisition runs before snapshot selection and uses the same scan as the pages.
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { derive, TabularError } from '@foliwake/tabular-core';

import { forEachBounded } from '../shared/bounded.js';
import type { Digest } from '../shared/canonical.js';
import type { CheckedSession } from '../sources/checked-session.js';
import { JobFailure } from '../sources/job-errors.js';
import type { ScanHandle, SourceDiagnostic } from '../sources/plugin-api.js';
import type { ScopePlan } from '../sources/scope-plan.js';
import { diag, type JobContext } from '../sources/sync-job.js';
import { CollectionProblem } from './collection-problem.js';
import { listDocuments } from './document-listing.js';
import type { DocumentDefinition, DocumentRootProblem, DocumentSyncPlan } from './document-plan.js';
import { type AcquiredDocument, type DocumentReader, readDocuments } from './document-reading.js';
import { documentFile, DOCUMENTS_DIR, type DocumentSnapshot, documentTable } from './document-snapshot.js';
import type { SnapshotBudget } from './table-read.js';

const WRITES_AT_ONCE = 8;

export interface DocumentsOutcome {
  files: DocumentSnapshot;
  /** Root → relative path → the fingerprint the document was listed with, for the next sync. */
  fingerprints: Record<string, Record<string, string>>;
  diagnostics: SourceDiagnostic[];
  /** What live code's documents add to the snapshot. */
  bytes: number;
  /** What those add that only other code reads; they use what live leaves. */
  optionalBytes: number;
  /** They are those of the base snapshot: the snapshot can only follow that one. */
  kept?: boolean;
}

/** What the documents of a sync are read with, and where they are kept. */
export interface DocumentAcquisition {
  session: CheckedSession;
  scan: ScanHandle;
  tmp: string;
  budget: SnapshotBudget;
  base: DocumentReader['base'];
  concurrency: number;
}

/** Keeps the bytes of documents once each; what they add to the snapshot is counted in the outcome. */
async function store(tmp: string, { outcome, written }: Progress, documents: AcquiredDocument[], optional: boolean) {
  const added = new Map(documents.filter(({ digest }) => !written.has(digest)).map((each) => [each.digest, each]));
  if (added.size > 0) await mkdir(path.join(tmp, DOCUMENTS_DIR), { recursive: true });
  await forEachBounded([...added.values()], WRITES_AT_ONCE, async ({ digest, bytes }) => {
    await writeFile(documentFile(tmp, digest), bytes);
    written.add(digest);
    outcome[optional ? 'optionalBytes' : 'bytes'] += bytes.length;
  });
}

function record(outcome: DocumentsOutcome, root: string, documents: readonly AcquiredDocument[]): void {
  const known = documents.filter(({ fingerprint }) => fingerprint !== null);
  outcome.files[root] = Object.fromEntries(documents.map(({ input, digest }) => [input.path, digest]));
  outcome.fingerprints[root] = Object.fromEntries(known.map(({ input, fingerprint }) => [input.path, fingerprint!]));
}

/** Derives the version one collection has of the documents, and stores it. */
async function deriveVersion(job: JobContext, definition: DocumentDefinition, documents: readonly AcquiredDocument[]) {
  const { collection, model } = definition;
  const table = documentTable(
    documents.map(({ input }) => input),
    definition,
  );
  const version = derive(table, model, collection, { signal: job.controller.signal });
  await job.options.collectionVersions?.(version);
}

/** Runs the work of one collection or root: what live code does not need is reported, and never stops the sync. */
async function isolated(job: JobContext, outcome: DocumentsOutcome, optional: boolean, work: () => Promise<void>) {
  try {
    await work();
  } catch (error) {
    if (job.controller.signal.aborted || !(error instanceof JobFailure) || !optional) throw error;
    const { retryable } = error;
    outcome.diagnostics.push(
      diag(job.source, 'sync', error.code, error.message, { severity: 'warning', retryable: retryable ?? false }),
    );
  }
}

/** A refusal of the documents by the rules of the collection, as a failure of the sync that names it. */
function refusalOf(job: JobContext, name: string, error: unknown): unknown {
  if (!(error instanceof TabularError) && !(error instanceof CollectionProblem)) return error;
  return new JobFailure(error.code, job.redact(`collection "${name}": ${error.message}`), 'rejected');
}

/** What the roots of one sync share: the outcome, and the files written so far. */
interface Progress {
  outcome: DocumentsOutcome;
  written: Set<Digest>;
  listed: number;
}

async function acquireRoot(
  reader: DocumentReader,
  root: string,
  definitions: readonly DocumentDefinition[],
  { tmp, progress }: { tmp: string; progress: Progress },
): Promise<void> {
  const { job } = reader;
  const { outcome } = progress;
  const items = await listDocuments(reader, root, progress.listed);
  progress.listed += items.length;
  const documents = await readDocuments(reader, root, items);
  const isOptional = definitions.every((each) => each.optional);
  await store(tmp, progress, documents, isOptional);
  record(outcome, root, documents);
  for (const definition of definitions) {
    const derived = () =>
      deriveVersion(job, definition, documents).catch((error: unknown) => {
        throw refusalOf(job, definition.collection.name, error);
      });
    await isolated(job, outcome, definition.optional, derived);
  }
}

const warningOf = (job: JobContext, { message }: DocumentRootProblem): SourceDiagnostic =>
  diag(job.source, 'sync', 'COLLECTION_CONFIG_INVALID', job.redact(message), { severity: 'warning' });

const newOutcome = (job: JobContext, { problems }: DocumentSyncPlan): DocumentsOutcome => ({
  files: {},
  fingerprints: {},
  diagnostics: problems.map((problem) => warningOf(job, problem)),
  bytes: 0,
  optionalBytes: 0,
});

/** A sync of named items, in a source whose documents only other code than live reads, keeps those of its base. */
export async function keepBaseDocuments(
  job: JobContext,
  plan: DocumentSyncPlan,
  { baseline, record: recorded }: Pick<ScopePlan, 'baseline' | 'record'>,
  tmp: string,
): Promise<DocumentsOutcome> {
  const outcome = { ...newOutcome(job, plan), kept: true };
  const known = baseline.manifest.collection_documents ?? {};
  for (const root of plan.roots.keys()) {
    if (!Object.hasOwn(known, root)) continue;
    outcome.files[root] = known[root]!;
    outcome.fingerprints[root] = recorded.documents?.[root] ?? {};
  }
  const digests = new Set(Object.values(outcome.files).flatMap((files) => Object.values(files)));
  if (digests.size > 0) await mkdir(path.join(tmp, DOCUMENTS_DIR), { recursive: true });
  const folder = path.dirname(baseline.filesDir);
  await forEachBounded([...digests], WRITES_AT_ONCE, async (digest) => {
    await copyFile(documentFile(folder, digest), documentFile(tmp, digest));
    outcome.optionalBytes += (await stat(documentFile(tmp, digest))).size;
  });
  return outcome;
}

/** The documents of every root of the plan, kept in the new snapshot. */
export async function acquireDocuments(
  job: JobContext,
  plan: DocumentSyncPlan,
  from: DocumentAcquisition,
): Promise<DocumentsOutcome> {
  const { tmp, budget, ...source } = from;
  const outcome = newOutcome(job, plan);
  const progress: Progress = { outcome, written: new Set(), listed: 0 };
  const room = () => budget.max - budget.used() - outcome.bytes - outcome.optionalBytes;
  for (const [root, definitions] of plan.roots) {
    const optional = definitions.every((each) => each.optional);
    const spends = optional ? 'waiting' : 'job';
    const reader: DocumentReader = { ...source, job, scanId: from.scan.scanId, room, budget: spends };
    await isolated(job, outcome, optional, () => acquireRoot(reader, root, definitions, { tmp, progress }));
  }
  return outcome;
}
