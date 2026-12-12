// One item of the read phase (moved from coordinator.ts `acquire`): its page (deferred, missing, refused
// or written once into the snapshot's files) and every media reference it makes, materialized.
import path from 'node:path';

import { type MediaTargetOf, mediaTargets } from './media-targets.js';
import { count } from '../observability/timings.js';
import { redactDiagnostic } from './secrets.js';
import { bindKey } from './identity.js';
import type {
  ItemDescriptor,
  MediaReference,
  MediaResult,
  PageResult,
  ScanHandle,
  SourceDiagnostic,
} from './plugin-api.js';
import { dataReferences, imageReferences } from './plugin-helpers.js';
import { dataMaxBytesOf } from './data-helpers.js';
import { deferrable, deferredWarning } from './deferral.js';
import { checkDocumentPath } from './materialized.js';
import { listedPathProblem } from './listed-paths.js';
import { type JobContext, diag } from './sync-job.js';
import type { Reader } from './acquire-read.js';

type ReadyPage = Extract<PageResult, { kind: 'ready' }>;
type Fail = (code: string, message: string, extra?: Partial<SourceDiagnostic>) => void;

export async function readOne(reader: Reader, item: ItemDescriptor): Promise<void> {
  const { job, ahead, deferred } = reader;
  const { source, redact } = job;
  const { diagnostics, pageIds, deferBase, baseByNative } = reader.facts;
  const { pluginDiagnostics } = reader.files;
  const pageId = pageIds.get(bindKey(source.id, item.nativeId));
  if (pageId === undefined) return; // identity conflict, reported above
  const page = await ahead.page(item);
  count('pages.read');
  if (page.kind === 'ready') count('pages.read.bytes', page.markdown.byteLength);
  if (
    page.kind === 'error' &&
    reader.deferring &&
    deferrable(page, deferBase, baseByNative.get(item.nativeId), pageId)
  ) {
    deferred.add(item.nativeId); // kept at its base version below (deferral.ts)
    diagnostics.push(
      deferredWarning({ ...redactDiagnostic(page.diagnostic, redact), source: source.id, nativeId: item.nativeId }),
    );
    return;
  }
  if (page.kind === 'missing' || page.kind === 'error') {
    if (page.kind === 'error' && page.diagnostic.code === 'SOURCE_RATE_LIMITED' && page.retryAfterMs !== null)
      job.retryAfterMs = Math.max(job.retryAfterMs ?? 0, page.retryAfterMs);
    diagnostics.push({
      ...redactDiagnostic(page.diagnostic, redact),
      source: source.id,
      nativeId: item.nativeId,
      severity: 'error',
      ...(page.kind === 'error' ? { retryable: page.retryable } : {}),
    });
    return;
  }
  const own: SourceDiagnostic[] = page.diagnostics.map((d) => ({
    ...redactDiagnostic(d, redact),
    source: source.id,
    nativeId: item.nativeId,
  }));
  diagnostics.push(...own);
  pluginDiagnostics.set(item.nativeId, own);
  const fail = (code: string, message: string, extra: Partial<SourceDiagnostic> = {}): void => {
    diagnostics.push(diag(source, 'readPage', code, message, { nativeId: item.nativeId, ...extra }));
  };
  if (!pageAcceptable(reader, item, page, fail)) return;
  await storePage(reader, item, pageId, page, fail);
}

// The page as the plugin returned it: registered normalization, pinned revision, no credential value, size, path.
function pageAcceptable(reader: Reader, item: ItemDescriptor, page: ReadyPage, fail: Fail): boolean {
  const { job } = reader;
  const { scan, registered } = reader.facts;
  const { documents } = reader.files;
  const leaks = (text: string | null | undefined): boolean => job.secrets.leaks(text);
  if (page.normalizationVersion !== registered.normalizationVersion) {
    fail(
      'SOURCE_INVALID_OUTPUT',
      `normalizationVersion ${page.normalizationVersion} differs from the registered ${registered.normalizationVersion}`,
    );
    return false;
  }
  if (scan.consistency === 'immutable-revision' && page.revision !== null && page.revision !== scan.revision) {
    fail('SOURCE_INVALID_OUTPUT', `the page was read at revision ${page.revision}, not the pinned ${scan.revision}`);
    return false;
  }
  if (scan.consistency === 'observed-current' && item.revision !== null && page.revision !== item.revision) {
    fail(
      'SOURCE_CHANGED',
      `the item changed during the sync (listed revision ${item.revision}, read ${page.revision ?? 'none'})`,
      { retryable: true, fix: 'Sync again.' },
    );
    return false;
  }
  const origins =
    page.locations.kind === 'identity'
      ? [page.locations.file]
      : page.locations.ranges.flatMap((r) =>
          r.origin.kind === 'file'
            ? [r.origin.file]
            : [r.origin.document, r.origin.tab ?? '', r.origin.element, r.origin.field ?? ''],
        );
  const markdownText = Buffer.from(page.markdown).toString('utf8');
  if (
    [
      page.document,
      page.revision,
      ...origins,
      ...page.media.flatMap((m) => [m.name, m.fingerprint ?? null]),
      ...Object.values(page.observed ?? {}),
    ].some(leaks) ||
    leaks(markdownText)
  ) {
    fail('SOURCE_INVALID_OUTPUT', 'the page result contains a credential value; it is never stored or published');
    return false;
  }
  if (page.markdown.byteLength > job.limits.maxPageBytes) {
    fail('SOURCE_LIMIT_EXCEEDED', `the page has ${page.markdown.byteLength} bytes (limit ${job.limits.maxPageBytes})`);
    return false;
  }
  const badPath = checkDocumentPath(page.document) ?? listedPathProblem(item, page.document);
  if (badPath || documents.has(page.document)) {
    fail('SOURCE_INVALID_OUTPUT', badPath ?? `two items use document ${page.document}`);
    return false;
  }
  return true;
}

// The document written once, then its media; every image it references must have been supplied.
async function storePage(
  reader: Reader,
  item: ItemDescriptor,
  pageId: string,
  page: ReadyPage,
  fail: Fail,
): Promise<void> {
  const { job, ahead, write, reuse, mediaByHandle } = reader;
  const { scan, diagnostics, authoringDefault } = reader.facts;
  const { filesDir, documents, itemMedia, written, media, mediaFingerprints } = reader.files;
  if (!(await write(page.document, page.markdown, 'document', item.nativeId))) return;
  documents.set(page.document, {
    nativeId: item.nativeId,
    pageId,
    revision: page.revision,
    bytes: page.markdown,
    locations: page.locations,
    observed: page.observed,
  });
  const contributed = new Set<string>();
  itemMedia.set(item.nativeId, contributed);
  const targetOf = mediaTargets(filesDir, page.document, job.options.dataExtensions);
  for (const ref of page.media) {
    const target = await materializeMedia(job, scan, item.nativeId, page.document, ref, {
      targetOf,
      filesDir,
      mediaByHandle,
      write,
      diagnostics,
      reuse,
      read: (r) => ahead.media(item.nativeId, r),
      counts: media,
    });
    if (target !== null) contributed.add(target);
    if (target !== null && typeof ref.fingerprint === 'string') mediaFingerprints.set(target, ref.fingerprint);
  }
  // Every data file the document links must have been supplied too (only on a site with data files).
  const dataOptions = { dataExtensions: job.options.dataExtensions ?? null, authoringDefault };
  for (const ref of dataReferences(page.markdown, page.document, dataOptions)) {
    if (!written.has(ref.path)) {
      const shown = job.redact(ref.reference);
      fail(
        'SOURCE_MEDIA_INCOMPLETE',
        `${page.document}: data file ${shown} is linked but the plugin supplied no media for it`,
      );
    }
  }
  // Every local image the document references must have been supplied: never a snapshot without its media bytes.
  for (const ref of imageReferences(page.markdown, page.document, { authoringDefault })) {
    if (!written.has(ref.path))
      fail(
        'SOURCE_MEDIA_INCOMPLETE',
        `${page.document}: image ${job.redact(ref.reference)} is referenced but the plugin supplied no media for it`,
      );
  }
}

interface MediaContext {
  /** Where a media name lands (media-targets.ts), or null: refused. */
  targetOf: MediaTargetOf;
  filesDir: string;
  mediaByHandle: Map<string, Uint8Array>;
  write: (relative: string, bytes: Uint8Array, what: string, nativeId: string) => Promise<boolean>;
  diagnostics: SourceDiagnostic[];
  /** Bytes of this path kept from the base (unchanged media fingerprint), or null: read. */
  reuse: (target: string, ref: MediaReference) => Promise<Uint8Array | null>;
  /** readMedia of `ref` (possibly started ahead), validated. */
  read: (ref: MediaReference) => Promise<MediaResult>;
  counts: { downloaded: number; reusedInSync: number };
}

/** Materializes one media reference; returns its source-relative path (null: refused, reported). */
async function materializeMedia(
  job: JobContext,
  scan: ScanHandle,
  nativeId: string,
  document: string,
  ref: MediaReference,
  ctx: MediaContext,
): Promise<string | null> {
  const { source } = job;
  // `name` resolves against the document's directory with the content rules (§5.2): inside the source, a local image
  // (or, on a site with data files, a data file, its companion record or a companion file it names).
  const target = await ctx.targetOf(ref.name);
  if (!target) {
    ctx.diagnostics.push(
      diag(
        source,
        'readMedia',
        'SOURCE_INVALID_OUTPUT',
        `media name ${JSON.stringify(job.redact(ref.name))} of ${document} ` +
          `is not a local ${mediaWords(job)} inside the source`,
        { nativeId },
      ),
    );
    return null;
  }
  let bytes = ctx.mediaByHandle.get(ref.handle);
  if (bytes) {
    count('media.reused-in-sync');
    ctx.counts.reusedInSync += 1;
  }
  if (!bytes) {
    const reused = await ctx.reuse(target, ref);
    if (reused) bytes = reused; // not shared by handle: another (unbound) page with the same handle downloads
  }
  if (!bytes) {
    const downloaded = await downloadMedia(job, scan, nativeId, target, ref, ctx);
    if (downloaded === null) return null;
    bytes = downloaded;
  }
  if (isOverDataLimit(job, nativeId, target, bytes, ctx)) return null; // reused bytes too
  await ctx.write(target, bytes, 'media', nativeId);
  return target;
}

// readMedia of one reference: refused (reported, null) on an error, the size limit or another revision.
async function downloadMedia(
  job: JobContext,
  scan: ScanHandle,
  nativeId: string,
  target: string,
  ref: MediaReference,
  ctx: MediaContext,
): Promise<Uint8Array | null> {
  const { source } = job;
  const media = await ctx.read(ref);
  count('media.read');
  if (media.kind !== 'error') count('media.read.bytes', media.bytes.byteLength);
  if (media.kind === 'error') {
    if (media.diagnostic.code === 'SOURCE_RATE_LIMITED' && media.retryAfterMs !== null)
      job.retryAfterMs = Math.max(job.retryAfterMs ?? 0, media.retryAfterMs);
    ctx.diagnostics.push({
      ...redactDiagnostic(media.diagnostic, job.redact),
      source: source.id,
      nativeId,
      severity: 'error',
      retryable: media.retryable,
    });
    return null;
  }
  if (media.bytes.byteLength > job.limits.maxMediaBytes) {
    ctx.diagnostics.push(
      diag(
        source,
        'readMedia',
        'SOURCE_LIMIT_EXCEEDED',
        `${target} has ${media.bytes.byteLength} bytes (limit ${job.limits.maxMediaBytes})`,
        { nativeId },
      ),
    );
    return null;
  }
  if (scan.consistency === 'immutable-revision' && media.revision !== null && media.revision !== scan.revision) {
    ctx.diagnostics.push(
      diag(
        source,
        'readMedia',
        'SOURCE_INVALID_OUTPUT',
        `${target} was read at revision ${media.revision}, not the pinned ${scan.revision}`,
        { nativeId },
      ),
    );
    return null;
  }
  ctx.counts.downloaded += 1;
  ctx.mediaByHandle.set(ref.handle, media.bytes);
  return media.bytes;
}

// What a media name may be on this site, for the message that refuses one.
function mediaWords(job: JobContext): string {
  return job.options.dataExtensions ? 'image or data file path' : 'image path';
}

// A data file, companion record or companion file over its class limit (data-helpers dataMaxBytesOf) is refused
// before it reaches the snapshot, whichever way its bytes came (read, shared in this sync or reused from the base).
function isOverDataLimit(job: JobContext, nativeId: string, target: string, bytes: Uint8Array, ctx: MediaContext) {
  const limit = job.options.dataExtensions ? dataMaxBytesOf(target) : null;
  if (limit === null || bytes.byteLength <= limit) return false;
  const message = `${target} has ${bytes.byteLength} bytes (limit ${limit})`;
  ctx.diagnostics.push(diag(job.source, 'readMedia', 'CONTENT_DATA_TOO_LARGE', message, { nativeId }));
  return true;
}
