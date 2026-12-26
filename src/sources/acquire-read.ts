// Read phase of a source sync's acquisition (moved from coordinator.ts `acquire`): every listed item
// that is not retained is read (plugin reads start ahead, capabilities.concurrentReads; commits stay in
// item order) and written once into the snapshot's files; an item still changing upstream is deferred
// to its base version; retained items are copied from the selected snapshot, verified byte for byte.
// `unretain` reads retained items after all (a fallback, a page linking to a changed path).
import { rm, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { imageReferencePath } from '../content/media.js';
import { type Digest, digestBytes } from '../shared/canonical.js';
import { count, phase } from '../observability/timings.js';
import type { PluginSource } from './config.js';
import { bindKey } from './identity.js';
import type {
  ItemDescriptor,
  LocationMap,
  MediaReference,
  MediaResult,
  ObservedValues,
  PageResult,
  ScanHandle,
  SourceBlock,
  SourceDiagnostic,
} from './plugin-api.js';
import type { ReadReason, ScopedFallbackCode } from './scoped.js';
import type { SnapshotItem } from './snapshots.js';
import { type ScopePlan, baselineMedia } from './scope-plan.js';
import { ReadAhead } from './read-ahead.js';
import type { CheckedSession } from './checked-session.js';
import { JobFailure, rejectionOf } from './job-errors.js';
import { validateMediaResult, validatePageResult } from './validate.js';
import { type JobContext, diag, operate } from './sync-job.js';
import { readOne } from './acquire-page.js';
import { replaceLinked } from './objects.js';
import { retainBase } from './acquire-retain.js';

export interface DocumentEntry {
  nativeId: string;
  pageId: string;
  revision: string | null;
  bytes: Uint8Array;
  locations: LocationMap;
  observed: ObservedValues | undefined;
}

/** The scope plan as it is now: a fallback drops it, deferred items bring the base back. */
export interface ScopeState {
  plan: ScopePlan | null;
  fallBack(code: ScopedFallbackCode, message: string): void;
}

/** What discovery decided, as the read phase uses it. */
export interface ReadFacts {
  active: CheckedSession;
  scan: ScanHandle;
  registered: Extract<PluginSource, { ok: true }>['registered'];
  items: ItemDescriptor[];
  byNative: Map<string, ItemDescriptor>;
  diagnostics: SourceDiagnostic[];
  pageIds: Map<string, string>;
  scope: ScopeState;
  reasons: Map<string, ReadReason[]>;
  retained: Set<string>;
  /** Kept items whose unchanged content fingerprint confirms them. */
  confirmed: ReadonlySet<string>;
  baseByNative: Map<string, SnapshotItem>;
  authoringDefault: string | null;
  /** The live code's block definitions, sent with every readPage (foliwake/plugin-api); null: none. */
  blocks: SourceBlock[] | null;
  deferBase: ScopePlan | null;
  maxSnapshotBytes: number;
  evidence: Map<string, Digest>;
}

/** The snapshot's files as read (the materialize phase continues from them). */
export interface SnapshotFiles {
  filesDir: string;
  written: Map<string, Digest>; // source-relative path → digest
  sharedChanged: Set<string>;
  documents: Map<string, DocumentEntry>;
  itemMedia: Map<string, Set<string>>; // native ID → media files it contributed
  pluginDiagnostics: Map<string, SourceDiagnostic[]>; // native ID → its page diagnostics (redacted)
  media: {
    downloaded: number;
    reusedEvidence: number;
    reusedInSync: number;
    retained: number;
    reusedFingerprint: number;
  };
  mediaFingerprints: Map<string, string>; // snapshot file → the media fingerprint it was read or kept with
}

/** The read phase's own state (acquire-page.ts reads one item with it). */
export interface Reader {
  job: JobContext;
  facts: ReadFacts;
  files: SnapshotFiles;
  totalBytes: number;
  /**
   * Files written from the baseline copy (a read may replace their bytes; then the retained page shows the new ones).
   */
  retainedFiles: Set<string>;
  deferred: Set<string>; // still changing upstream: retained from the base, not verified
  deferring: boolean; // only the first read of an item may defer it (a re-read after unretain may not)
  mediaByHandle: Map<string, Uint8Array>;
  progress: { done: number; total: number };
  ahead: ReadAhead<PageResult, MediaResult>;
  write: (relative: string, bytes: Uint8Array, what: string, nativeId: string) => Promise<boolean>;
  reuse: (target: string, ref: MediaReference) => Promise<Uint8Array | null>;
}

export interface ReadSteps {
  unretain(ids: readonly string[], why: ReadReason): Promise<void>;
  /** Bytes of pages and media this snapshot holds so far (counted against `maxSnapshotBytes`). */
  bytes(): number;
}

export function newSnapshotFiles(filesDir: string): SnapshotFiles {
  return {
    filesDir,
    written: new Map<string, Digest>(),
    sharedChanged: new Set<string>(),
    documents: new Map<string, DocumentEntry>(),
    itemMedia: new Map<string, Set<string>>(),
    pluginDiagnostics: new Map<string, SourceDiagnostic[]>(),
    media: { downloaded: 0, reusedEvidence: 0, reusedInSync: 0, retained: 0, reusedFingerprint: 0 },
    mediaFingerprints: new Map<string, string>(),
  };
}

/** Reads every item that is not retained, then copies the retained ones from the base. */
export async function readItems(job: JobContext, facts: ReadFacts, files: SnapshotFiles): Promise<ReadSteps> {
  const reader = newReader(job, facts, files);
  const { items, retained, deferBase, scope } = facts;
  const { deferred } = reader;
  await readAll(
    reader,
    items.filter((i) => !retained.has(i.nativeId)),
  );
  reader.deferring = false;
  // a fallback read every other item; the deferred ones come from the base
  if (deferred.size > 0) scope.plan ??= deferBase;
  for (const id of deferred) retained.add(id);
  count('pages.deferred', deferred.size);
  await retainBase(reader, (ids: readonly string[], why: ReadReason) => unretain(reader, ids, why));
  return { unretain: (ids, why) => unretain(reader, ids, why), bytes: () => reader.totalBytes };
}

function newReader(job: JobContext, facts: ReadFacts, files: SnapshotFiles): Reader {
  const reader: Reader = {
    job,
    facts,
    files,
    totalBytes: 0,
    retainedFiles: new Set<string>(),
    deferred: new Set<string>(),
    deferring: true,
    mediaByHandle: new Map<string, Uint8Array>(),
    progress: { done: 0, total: 0 },
    ahead: undefined as unknown as Reader['ahead'],
    write: (relative: string, bytes: Uint8Array, what: string, nativeId: string): Promise<boolean> =>
      phase('snapshot.write-file', () => writeOnce(reader, relative, bytes, what, nativeId)),
    reuse: (target, ref) => reuse(reader, target, ref),
  };
  reader.ahead = newAhead(reader, 1);
  return reader;
}

async function writeOnce(
  reader: Reader,
  relative: string,
  bytes: Uint8Array,
  what: string,
  nativeId: string,
): Promise<boolean> {
  const { source } = reader.job;
  const { filesDir, written, sharedChanged } = reader.files;
  const { diagnostics, maxSnapshotBytes } = reader.facts;
  const { retainedFiles } = reader;
  const digest = digestBytes(bytes);
  const known = written.get(relative);
  const absolute = path.join(filesDir, ...relative.split('/'));
  if (known !== undefined) {
    if (known === digest) return true;
    if (what === 'media' && retainedFiles.has(relative)) {
      // Bytes read now replace bytes kept from the baseline under the same name (as a full read would).
      await replaceLinked(absolute, bytes); // a kept file is a link of an object: never written through
      written.set(relative, digest);
      retainedFiles.delete(relative);
      sharedChanged.add(relative);
      return true;
    }
    diagnostics.push(
      diag(source, 'sync', 'SOURCE_INVALID_OUTPUT', `${what} ${relative} has two different contents`, { nativeId }),
    );
    return false;
  }
  reader.totalBytes += bytes.byteLength;
  if (reader.totalBytes > maxSnapshotBytes)
    throw new JobFailure('SOURCE_LIMIT_EXCEEDED', `the snapshot exceeds ${maxSnapshotBytes} bytes`);
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, bytes, { flag: 'wx' });
  written.set(relative, digest);
  return true;
}

// Caller-attested media evidence is DISABLED: bytes kept on it became part of a
// selected snapshot before the caller's post-sync proof had bound them. Evidence a caller still passes is ignored
// (counted). What is reused instead is the PLUGIN's own attestation in this scan: a media fingerprint equal to the
// one the base recorded for that file (baselineMedia).
async function reuse(reader: Reader, target: string, ref: MediaReference): Promise<Uint8Array | null> {
  const {
    job,
    files: { media },
  } = reader;
  const {
    evidence,
    scope: { plan },
  } = reader.facts;
  if (evidence.has(target)) count('media.evidence-ignored');
  const bytes = await baselineMedia(plan, target, ref, job.limits.maxMediaBytes);
  if (bytes) {
    count('media.reused-fingerprint');
    media.reusedFingerprint += 1;
  }
  return bytes;
}

function throwIfErrors(diagnostics: SourceDiagnostic[]): void {
  const rejection = rejectionOf(diagnostics);
  if (rejection) throw rejection;
}

// Plugin reads of the next items start ahead (capabilities.concurrentReads); commits stay in item order.
function readPageOf(reader: Reader, item: ItemDescriptor): Promise<PageResult> {
  const { job } = reader;
  const { source } = job;
  const { active, scan, pageIds, authoringDefault, blocks } = reader.facts;
  const pageId = pageIds.get(bindKey(source.id, item.nativeId))!;
  const siteHosts = job.options.siteHosts ?? null;
  const data = job.options.dataExtensions ? { dataExtensions: job.options.dataExtensions } : {};
  return phase('read.page', () =>
    operate(
      job,
      'readPage',
      (op) =>
        active.call('readPage', [
          {
            ...{ scanId: scan.scanId, nativeId: item.nativeId, pageId, expectedRevision: item.revision },
            ...{ authoringDefault, blocks, siteHosts, ...data },
          },
          op,
        ]),
      (value) => validatePageResult(value, { nativeId: item.nativeId, pageId }),
    ),
  );
}

function readMediaOf(reader: Reader, nativeId: string, ref: MediaReference): Promise<MediaResult> {
  const { job } = reader;
  const { active, scan } = reader.facts;
  return phase('read.media', () =>
    operate(
      job,
      'readMedia',
      (op) => active.call('readMedia', [{ scanId: scan.scanId, nativeId, handle: ref.handle }, op]),
      validateMediaResult,
    ),
  );
}

async function wantsMedia(reader: Reader, _nativeId: string, document: string, ref: MediaReference): Promise<boolean> {
  const {
    job,
    mediaByHandle,
    files: { filesDir },
  } = reader;
  const { plan } = reader.facts.scope;
  if (mediaByHandle.has(ref.handle)) return false;
  const target = imageReferencePath({
    contentRoot: filesDir,
    sourceFile: path.join(filesDir, ...document.split('/')),
    reference: ref.name,
  });
  return target !== null && (await baselineMedia(plan, target, ref, job.limits.maxMediaBytes)) === null;
}

function newAhead(reader: Reader, concurrency: number): ReadAhead<PageResult, MediaResult> {
  return new ReadAhead<PageResult, MediaResult>(concurrency, {
    readPage: (item) => readPageOf(reader, item),
    readMedia: (nativeId, ref) => readMediaOf(reader, nativeId, ref),
    wantsMedia: (nativeId, document, ref) => wantsMedia(reader, nativeId, document, ref),
  });
}

async function readAll(reader: Reader, list: readonly ItemDescriptor[]): Promise<void> {
  const { job, progress } = reader;
  const { source } = job;
  const { registered, pageIds, diagnostics } = reader.facts;
  reader.ahead = newAhead(reader, registered.descriptor.capabilities.concurrentReads ?? 1);
  const reading = list.filter((i) => pageIds.has(bindKey(source.id, i.nativeId)));
  progress.total += reading.length;
  await reader.ahead.run(reading, async (item) => {
    await readOne(reader, item);
    progress.done += 1;
    job.options.onProgress?.({ phase: 'reading', done: progress.done, total: progress.total });
  });
  throwIfErrors(diagnostics);
}

// Retained items stop being retained (a fallback, or a page linking to a changed path): their copied document goes,
// they are read.
async function unretain(reader: Reader, ids: readonly string[], why: ReadReason): Promise<void> {
  const { retained, reasons, baseByNative, byNative } = reader.facts;
  const { filesDir, documents, written, itemMedia } = reader.files;
  for (const id of ids) {
    if (!retained.delete(id)) continue;
    reasons.set(id, [...(reasons.get(id) ?? []), why]);
    const before = baseByNative.get(id);
    if (before && documents.get(before.document)?.nativeId === id) {
      documents.delete(before.document);
      written.delete(before.document);
      await rm(path.join(filesDir, ...before.document.split('/')), { force: true });
    }
    itemMedia.delete(id);
  }
  await readAll(
    reader,
    ids.map((id) => byNative.get(id)).filter((i): i is ItemDescriptor => i !== undefined),
  );
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
