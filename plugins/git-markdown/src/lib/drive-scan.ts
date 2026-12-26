// The Drive art folder in a git-markdown scan: opening it for a new scan, checking it in checkConnection,
// reading the source's own art manifest from the commit, and what listing and readPage add with it (item
// and media fingerprints, the warning about Drive images also committed in Git).
import type { OperationContext, SourceDiagnostic } from 'foliwake/plugin-api';

import type { DriveArt } from './drive-art.js';
import type { Refused } from './drive-files.js';
import type { DriveImages } from './drive-images.js';
import { codedError, isRepositoryFailure, retryAfterOf } from './failures.js';
import { itemFingerprint, mediaFingerprint } from './fingerprints.js';
import type { Index, PageItem, Scan } from './scan-types.js';
import type { SessionTools } from './session-tools.js';
import { shadowedMessage } from './drive-art.js';

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const SHADOWED_FIX = 'Remove the file from Git; the Drive art folder is the only source of these images.';

/**
 * `{ fingerprint }` of a Drive image, so an unchanged image is reused from the base snapshot
 * without a download; {} for a Git image or one without a fingerprint (readMedia reports why).
 */
export async function driveFingerprint(
  scan: Scan,
  handle: string,
  op: OperationContext,
): Promise<{ fingerprint?: string }> {
  if (!scan.art?.owns(handle)) return {};
  const found = await scan.art.resolve(op, handle);
  const fingerprint = found.ok ? mediaFingerprint(found.image) : null;
  return fingerprint === null ? {} : { fingerprint };
}

/** Warnings of a page whose Drive images are also committed in Git (the Git files are ignored). */
export function shadowedWarnings(
  tools: SessionTools,
  scan: Scan,
  item: PageItem,
  handles: readonly string[],
): SourceDiagnostic[] {
  const shadowed = handles.filter((h) => scan.art?.owns(h) && scan.index.byPath.has(h));
  return shadowed.map((handle) =>
    tools.diagnostic({
      code: 'CONTENT_IMAGE_IGNORED',
      severity: 'warning',
      operation: 'readPage',
      nativeId: item.nativeId,
      message: shadowedMessage(tools.repoPath(handle)),
      fix: SHADOWED_FIX,
      origin: tools.fileOrigin(item.file),
    }),
  );
}

/** The fingerprint of a listed item, or null when it has a problem or an input that cannot be covered. */
export async function listedFingerprint(scan: Scan, item: PageItem, op: OperationContext): Promise<string | null> {
  if (item.problem || item.bytes === null) return null;
  const sameId = scan.byNativeId.get(item.nativeId)?.length ?? 0;
  const input = { path: item.path, file: item.file, bytes: item.bytes, sameId };
  const { art, keys, dataExtensions } = scan;
  return itemFingerprint(input, { byPath: scan.index.byPath, art, keys, op, dataExtensions });
}

const manifestFailure = (code: string, message: string, retryable = false): Refused => ({
  ok: false,
  problem: { code, message, fix: null, retryable, retryAfterMs: null },
});

/**
 * The source's own art manifest (`driveImages.manifest`) from the pinned commit: its bytes, null when the commit
 * has none, or the repository's failure.
 */
export async function ownManifest(
  tools: SessionTools,
  driveArt: DriveArt | null,
  index: Index,
  op: OperationContext,
): Promise<{ bytes: Uint8Array | null } | Refused> {
  const entry = driveArt ? index.byPath.get(driveArt.manifest) : undefined;
  if (!entry) return { bytes: null };
  const repository = tools.accessOf(op);
  if (typeof repository === 'string') return manifestFailure('SOURCE_UNSUPPORTED', repository);
  try {
    return { bytes: await repository.read(entry.path, MAX_MANIFEST_BYTES) };
  } catch (error) {
    if (!isRepositoryFailure(error)) throw error;
    return manifestFailure(error.code, `${tools.repoPath(entry.path)}: ${error.message}`, error.retryable);
  }
}

/**
 * The Drive art folder of a new scan, checked once per scan (it must exist, be shared and be a
 * folder); a failure rejects the scan with the Drive code.
 */
export async function driveImagesOf(
  tools: SessionTools,
  driveArt: DriveArt | null,
  op: OperationContext,
): Promise<DriveImages | null> {
  if (!driveArt) return null;
  try {
    return await driveArt.beginScan(op);
  } catch (error) {
    if (!isRepositoryFailure(error)) throw error;
    const message = `git-markdown ${tools.sourceId}: Drive art folder: ${tools.redact(error.message)}`;
    throw codedError(error.code, message, { retryable: error.retryable, retryAfterMs: retryAfterOf(error) });
  }
}

/** The Drive art folder's problem in checkConnection, as a diagnostic, or null. */
export async function driveConnectionProblem(
  tools: SessionTools,
  driveArt: DriveArt | null,
  op: OperationContext,
): Promise<SourceDiagnostic | null> {
  const found = driveArt ? await driveArt.check(op) : null;
  if (!found) return null;
  op.logger.warn(tools.redact(`git-markdown ${tools.sourceId}: the Drive art folder check failed (${found.code})`));
  return tools.diagnostic({ ...found, operation: 'checkConnection' });
}
