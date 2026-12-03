// readPage and readMedia of a google-drive-markdown scan. readPage serves the
// exact bytes discovery read (discovery.js), after the full credential check
// of its text, with its image references; readMedia downloads a referenced
// image once per scan and returns only the bytes it was listed with.
import { SourceFailure } from '@foliwake/google-docs/http';
import { frontMatterId, imageReferences, isValidPageId, substituteFrontMatterId } from 'foliwake/plugin-helpers';

import * as errors from './errors.js';
import { mediaFingerprint } from './fingerprints.js';
import { GOOGLE_DRIVE_MARKDOWN_NORMALIZATION, MAX_PATH, MEDIA_TYPES, isHidden } from './policy.js';
import { isDocMediaHandle, readDocMedia, readDocPage } from './readers/doc-page.js';
import { downloadSettled, matchesListing } from './settle.js';
import { extensionOf } from './tree.js';

/**
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {import('foliwake/plugin-api').SourceSession} SourceSession
 * @typedef {import('foliwake/plugin-api').PageResult} PageResult
 * @typedef {import('foliwake/plugin-api').MediaResult} MediaResult
 * @typedef {import('foliwake/plugin-api').MediaReference} MediaReference
 * @typedef {import('foliwake/plugin-api').SourceDiagnostic} SourceDiagnostic
 * @typedef {import('./plugin.js').Session} Session
 * @typedef {import('./discovery.js').Scan} Scan
 * @typedef {import('./read-markdown.js').PageItem} PageItem
 * @typedef {import('./errors.js').Problem} Problem
 * @typedef {Parameters<SourceSession['readPage']>[0]} PageRequest
 * @typedef {Parameters<SourceSession['readMedia']>[0]} MediaRequest
 */

/** Line (1-based) of the first occurrence of `needle` in `text`, or 1. @param {string} text @param {string} needle */
function lineOf(text, needle) {
  const at = text.indexOf(needle);
  if (at <= 0) return 1;
  let line = 1;
  for (let i = 0; i < at; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/**
 * The warning for a front-matter `id` a file-ID source does not use.
 * @param {Session} session @param {PageItem} item @param {string} written @param {{ nativeId: string, pageId: string }} request
 * @returns {SourceDiagnostic}
 */
function ignoredIdWarning({ safe }, item, written, request) {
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

/**
 * Why an image reference cannot be read, or null when it names a listed image.
 * @param {Session} session
 * @param {Scan} scan
 * @param {string} handle folder-relative image path
 * @param {OperationContext} op
 * @returns {Problem | null}
 */
export function imageProblem({ safe }, scan, handle, op) {
  const file = safe.shownPath(handle, scan.byPath.get(handle)?.id ?? null);
  const segments = handle.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    const parent = scan.byPath.get(segments.slice(0, i).join('/'));
    if (parent?.kind === 'shortcut') return errors.imageThroughShortcut(file, safe.shownPath(parent.path, parent.id));
    if (parent && parent.kind !== 'folder') {
      return errors.imageParentNotFolder(file, safe.shownPath(parent.path, parent.id));
    }
  }
  if (isHidden(handle)) return errors.imageHidden(file);
  const entry = scan.byPath.get(handle);
  if (!entry) {
    const lower = handle.toLowerCase();
    const near = [...scan.byPath.keys()].find((p) => p.toLowerCase() === lower);
    return errors.imageNotFound(
      file,
      near === undefined ? null : safe.shownPath(near, scan.byPath.get(near)?.id ?? null),
    );
  }
  if (entry.kind === 'shortcut') return errors.imageIsShortcut(file);
  if (entry.kind === 'folder') return errors.imageIsFolder(file);
  if (entry.kind !== 'image') return errors.imageType(file, Object.keys(MEDIA_TYPES));
  if (entry.md5 === null) return errors.imageWithoutChecksum(file);
  if (entry.size !== null && entry.size > op.limits.maxMediaBytes) {
    return errors.imageTooLarge(file, entry.size, op.limits.maxMediaBytes);
  }
  return null;
}

/**
 * What a page records of its Drive file: its ID, revision and type (authors.locate tells a document by it).
 * @param {import('./tree.js').Entry | undefined} entry @param {string | null} revision
 */
function observedFile(entry, revision) {
  return { drive_file: entry?.id ?? null, drive_revision: revision, drive_mime: entry?.mimeType || null };
}

/**
 * One page of a scan: the bytes discovery read (the front-matter id mapped to the page ID), its
 * image references, or this page's error.
 * @param {Session} session
 * @param {Scan} scan
 * @param {PageRequest} request
 * @param {OperationContext} op
 * @returns {Promise<PageResult>}
 */
export async function readPage(session, scan, request, op) {
  const { safe, byFileId } = session;
  /** @type {(problem: Problem, file: string | null) => PageResult} */
  const fail = ({ code, message, fix = null, retryable = false }, file) => ({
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
  if (op.signal.aborted) return fail(errors.cancelled(), null);
  const list = scan.byNativeId.get(request.nativeId) ?? [];
  const [item] = list;
  if (!item) {
    const { code, message } = errors.pageMissing(session.target);
    const missing = safe.diagnostic({
      code,
      severity: 'warning',
      operation: 'readPage',
      nativeId: request.nativeId,
      message,
    });
    return { kind: 'missing', nativeId: request.nativeId, diagnostic: missing };
  }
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
  /** @type {Uint8Array} */
  let markdown;
  /** @type {SourceDiagnostic[]} */
  const notes = [];
  // File-ID identity: a document without `id` is returned as it is (the engine gives it its page ID); a written
  // one is replaced by the page ID, with a warning — the file, not that line, identifies the page.
  const written = byFileId ? frontMatterId(bytes) : request.nativeId;
  if (byFileId && written !== null && written !== request.pageId) {
    notes.push(ignoredIdWarning(session, item, written, request));
  }
  try {
    const asIs = byFileId ? written === null || written === request.pageId : request.pageId === request.nativeId;
    markdown = asIs ? bytes : substituteFrontMatterId(bytes, request.pageId);
  } catch (error) {
    return fail(errors.pageIdNotMapped(item.label, request.pageId, error), item.file);
  }
  const text = new TextDecoder('utf-8').decode(bytes);
  // Never a page that carries a credential of this source (also behind Markdown backslash escapes).
  // Every form a reader could get back (escapes, character references, inline markup removed): see leaks().
  if (safe.markdownLeaks(text)) {
    return fail(errors.credentialInPage(item.file || item.label), item.file === '' ? null : item.file);
  }
  /** @type {MediaReference[]} */
  const media = [];
  for (const ref of imageReferences(bytes, item.path, { authoringDefault: request.authoringDefault ?? null })) {
    if (ref.reference.length > MAX_PATH || safe.drivePath(ref.path).length > MAX_PATH) {
      return fail(errors.imagePathTooLong(item.label, MAX_PATH), item.file);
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

/**
 * One image a page of this scan references: downloaded once per scan, only the listed bytes.
 * @param {Session} session
 * @param {Scan} scan
 * @param {MediaRequest} request
 * @param {OperationContext} op
 * @returns {Promise<MediaResult>}
 */
export async function readMedia(session, scan, request, op) {
  const { safe } = session;
  if (isDocMediaHandle(request.handle)) return readDocMedia(session, scan, request, op);
  const file = safe.shownPath(request.handle, scan.byPath.get(request.handle)?.id ?? null);
  const users = scan.handles.get(request.handle);
  const origin = users?.get(request.nativeId) ?? safe.fileOrigin(safe.drivePath(request.handle));
  /** @type {(problem: Problem, retryAfterMs?: number | null) => MediaResult} */
  const fail = ({ code, message, fix = null, retryable = false }, retryAfterMs = null) => ({
    kind: 'error',
    diagnostic: safe.diagnostic({
      code,
      operation: 'readMedia',
      nativeId: request.nativeId,
      message,
      retryable,
      fix,
      origin,
    }),
    retryable,
    retryAfterMs,
  });
  if (op.signal.aborted) return fail(errors.cancelled());
  // Handles are opaque to the engine; only ones this scan issued are read.
  if (!users) return fail(errors.unknownMediaHandle());
  const problem = imageProblem(session, scan, request.handle, op);
  if (problem) return fail(problem);
  const entry = scan.byPath.get(request.handle);
  const mediaType = MEDIA_TYPES[extensionOf(request.handle)];
  if (!entry || !mediaType) return fail(errors.imageType(file, null));
  let pending = scan.media.get(request.handle);
  if (!pending) {
    pending = (async () => {
      const read = await downloadSettled(session.drive, op, entry, op.limits.maxMediaBytes, file, session.settle);
      // Only the listed bytes (sha256Checksum when listed, else md5Checksum): readPage already gave the engine this
      // image's fingerprint from the listing, so a newer version that a retry found waits for the next sync.
      if (!read.settled || !matchesListing(entry, read.bytes)) throw errors.imageStillBeingSaved(file);
      return { bytes: read.bytes, revision: entry.revision };
    })();
    scan.media.set(request.handle, pending);
    // A failed download may be retried by a later request of this scan.
    pending.catch(() => scan.media.delete(request.handle));
  }
  try {
    const { bytes, revision } = await pending;
    return { kind: 'ready', bytes: new Uint8Array(bytes), mediaType, revision };
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    return fail(
      { code: error.code, message: error.message, fix: error.fix, retryable: error.retryable },
      error.retryAfterMs,
    );
  }
}
