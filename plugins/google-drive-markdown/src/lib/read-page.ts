// readPage and readMedia of a google-drive-markdown scan. readPage serves the
// exact bytes discovery read (discovery.ts), after the full credential check
// of its text, with its image references; readMedia (read-media.ts) downloads a referenced
// image once per scan and returns only the bytes it was listed with.
import type {
  MediaReference,
  OperationContext,
  PageResult,
  SourceDiagnostic,
  SourceSession,
} from 'foliwake/plugin-api';
import { frontMatterId, imageReferences, isValidPageId, substituteFrontMatterId } from 'foliwake/plugin-helpers';

import type { Scan } from './discovery.js';
import * as errors from './errors.js';
import type { Problem } from './errors.js';
import { mediaFingerprint } from './fingerprints.js';
import { imageProblem } from './image-problem.js';
import { GOOGLE_DRIVE_MARKDOWN_NORMALIZATION, MAX_PATH } from './policy.js';
import type { PageItem } from './read-markdown.js';
import { readDocPage } from './readers/doc-page.js';
import type { Session } from './session.js';
import type { Entry } from './tree.js';

export { imageProblem } from './image-problem.js';
export { readMedia } from './read-media.js';

type PageRequest = Parameters<SourceSession['readPage']>[0];
type Fail = (problem: Problem, file: string | null) => PageResult;

/** Line (1-based) of the first occurrence of `needle` in `text`, or 1. */
function lineOf(text: string, needle: string) {
  const at = text.indexOf(needle);
  if (at <= 0) return 1;
  let line = 1;
  for (let i = 0; i < at; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/** The warning for a front-matter `id` a file-ID source does not use. */
function ignoredIdWarning(
  { safe }: Session,
  item: PageItem,
  written: string,
  request: { nativeId: string; pageId: string },
): SourceDiagnostic {
  const line = isValidPageId(written) ? `\`id: ${written}\`` : 'the `id:` line';
  const { code, message, fix } = errors.pageIdIgnored(item.label, line, request.pageId);
  return safe.diagnostic({
    code,
    severity: 'warning',
    operation: 'readPage',
    nativeId: request.nativeId,
    origin: item.file === '' ? null : safe.fileOrigin(item.file),
    message,
    fix,
  });
}

/** What a page records of its Drive file: its ID, revision and type (authors.locate tells a document by it). */
function observedFile(entry: Entry | undefined, revision: string | null) {
  return { drive_file: entry?.id ?? null, drive_revision: revision, drive_mime: entry?.mimeType || null };
}

/** The error result of a page request, with its texts redacted. */
function pageFailure(session: Session, request: PageRequest): Fail {
  const { safe } = session;
  return ({ code, message, fix = null, retryable = false }, file) => ({
    kind: 'error',
    nativeId: request.nativeId,
    diagnostic: safe.diagnostic({
      code,
      operation: 'readPage',
      nativeId: request.nativeId,
      message,
      fix,
      retryable,
      origin: file === null ? null : safe.fileOrigin(file),
    }),
    retryable,
    retryAfterMs: null,
  });
}

/** The result for a native ID no listed file carries. */
function missingPage(session: Session, request: PageRequest): PageResult {
  const { code, message } = errors.pageMissing(session.target);
  const missing = session.safe.diagnostic({
    code,
    severity: 'warning',
    operation: 'readPage',
    nativeId: request.nativeId,
    message,
  });
  return { kind: 'missing', nativeId: request.nativeId, diagnostic: missing };
}

/** The id a file-ID page has written in its front matter; with front-matter identity, the native ID. */
function writtenId(session: Session, bytes: Uint8Array, request: PageRequest) {
  return session.byFileId ? frontMatterId(bytes) : request.nativeId;
}

/**
 * The Markdown a page is served with: the bytes as read, or with the front-matter id replaced by the page ID.
 * Throws when the id cannot be mapped.
 */
function servedMarkdown(session: Session, bytes: Uint8Array, written: string | null, request: PageRequest) {
  const asIs = session.byFileId ? written === null || written === request.pageId : request.pageId === request.nativeId;
  return asIs ? bytes : substituteFrontMatterId(bytes, request.pageId);
}

/**
 * The media references of a page (every local image reference is offered; readMedia reports one that cannot
 * be read, tied to this page and line), or the problem of a reference whose path is too long.
 */
function mediaOf(
  session: Session,
  scan: Scan,
  item: PageItem,
  bytes: Uint8Array,
  text: string,
  request: PageRequest,
  op: OperationContext,
): MediaReference[] | Problem {
  const { safe } = session;
  const media: MediaReference[] = [];
  for (const ref of imageReferences(bytes, item.path, { authoringDefault: request.authoringDefault ?? null })) {
    if (ref.reference.length > MAX_PATH || safe.drivePath(ref.path).length > MAX_PATH) {
      return errors.imagePathTooLong(item.label, MAX_PATH);
    }
    const origin = safe.fileOrigin(item.file, lineOf(text, ref.reference));
    // Every local image reference is offered; readMedia reports one that cannot be read, tied to this page and line.
    const users = scan.handles.get(ref.path) ?? new Map();
    if (origin) users.set(request.nativeId, origin);
    scan.handles.set(ref.path, users);
    const readable = imageProblem(session, scan, ref.path, op) === null;
    media.push({
      name: ref.reference,
      handle: ref.path,
      origin,
      fingerprint: mediaFingerprint(scan.byPath.get(ref.path), readable),
    });
  }
  return media;
}

/**
 * One page of a scan: the bytes discovery read (the front-matter id mapped to the page ID), its
 * image references, or this page's error.
 */
export async function readPage(
  session: Session,
  scan: Scan,
  request: PageRequest,
  op: OperationContext,
): Promise<PageResult> {
  const { safe } = session;
  const fail = pageFailure(session, request);
  if (op.signal.aborted) return fail(errors.cancelled(), null);
  const list = scan.byNativeId.get(request.nativeId) ?? [];
  const [item] = list;
  if (!item) return missingPage(session, request);
  if (list.length > 1) {
    const labels = list.map((e) => e.label);
    return fail(errors.pageIdDuplicate(request.nativeId, labels), item.file);
  }
  if (item.doc && !item.problem) return readDocPage(session, scan, item, request, op);
  if (item.problem || item.bytes === null) {
    return fail(item.problem ?? errors.pageNotRead(item.label), item.file === '' ? null : item.file);
  }
  // No silent fallback: this scan holds exactly the bytes it listed.
  if (request.expectedRevision !== null && request.expectedRevision !== item.revision) {
    return fail(errors.revisionChanged(item.label, request.expectedRevision, item.revision), item.file);
  }
  const bytes = item.bytes;
  let markdown: Uint8Array;
  const notes: SourceDiagnostic[] = [];
  // File-ID identity: a document without `id` is returned as it is (the engine gives it its page ID); a written
  // one is replaced by the page ID, with a warning — the file, not that line, identifies the page.
  const written = writtenId(session, bytes, request);
  if (session.byFileId && written !== null && written !== request.pageId) {
    notes.push(ignoredIdWarning(session, item, written, request));
  }
  try {
    markdown = servedMarkdown(session, bytes, written, request);
  } catch (error) {
    return fail(errors.pageIdNotMapped(item.label, request.pageId, error), item.file);
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  // Never a page that carries a credential of this source (also behind Markdown backslash escapes).
  // Every form a reader could get back (escapes, character references, inline markup removed): see leaks().
  if (safe.markdownLeaks(text)) {
    return fail(errors.credentialInPage(item.file || item.label), item.file === '' ? null : item.file);
  }
  const media = mediaOf(session, scan, item, bytes, text, request, op);
  if (!Array.isArray(media)) return fail(media, item.file);
  return {
    kind: 'ready',
    nativeId: request.nativeId,
    pageId: request.pageId,
    revision: item.revision,
    normalizationVersion: GOOGLE_DRIVE_MARKDOWN_NORMALIZATION,
    fetchedAt: new Date().toISOString(),
    document: item.path,
    markdown,
    locations: { kind: 'identity', file: item.file },
    media,
    diagnostics: notes,
    observed: observedFile(scan.byPath.get(item.path), item.revision),
  };
}
