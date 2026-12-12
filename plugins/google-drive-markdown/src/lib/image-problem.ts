// Why an image a google-drive-markdown page references cannot be read from this scan's listing (a shortcut
// or a file on the way, a hidden name, a missing or case-different path, another kind of file, no checksum,
// too big), or null when it names a listed image. readPage asks for its fingerprint, readMedia before reading.
import type { OperationContext } from 'foliwake/plugin-api';

import type { Scan } from './discovery.js';
import * as errors from './errors.js';
import type { Problem } from './errors.js';
import { MEDIA_TYPES, isHidden } from './policy.js';
import type { SafeText } from './safe-text.js';

/** The problem of a folder on the image's path that is a shortcut or a file, or null. */
function parentProblem(safe: SafeText, scan: Scan, handle: string, file: string): Problem | null {
  const segments = handle.split('/');
  for (let i = 1; i < segments.length; i += 1) {
    const parent = scan.byPath.get(segments.slice(0, i).join('/'));
    if (parent?.kind === 'shortcut') return errors.imageThroughShortcut(file, safe.shownPath(parent.path, parent.id));
    if (parent && parent.kind !== 'folder') {
      return errors.imageParentNotFolder(file, safe.shownPath(parent.path, parent.id));
    }
  }
  return null;
}

/** The not-found problem of an unlisted path, naming a listed path that differs only in case. */
function notFound(safe: SafeText, scan: Scan, handle: string, file: string): Problem {
  const lower = handle.toLowerCase();
  const near = [...scan.byPath.keys()].find((p) => p.toLowerCase() === lower);
  return errors.imageNotFound(
    file,
    near === undefined ? null : safe.shownPath(near, scan.byPath.get(near)?.id ?? null),
  );
}

/**
 * Why an image reference cannot be read, or null when it names a listed image.
 * `handle`: the folder-relative image path.
 */
export function imageProblem(
  { safe }: { safe: SafeText },
  scan: Scan,
  handle: string,
  op: OperationContext,
): Problem | null {
  const file = safe.shownPath(handle, scan.byPath.get(handle)?.id ?? null);
  const onTheWay = parentProblem(safe, scan, handle, file);
  if (onTheWay !== null) return onTheWay;
  if (isHidden(handle)) return errors.imageHidden(file);
  const entry = scan.byPath.get(handle);
  if (!entry) return notFound(safe, scan, handle, file);
  if (entry.kind === 'shortcut') return errors.imageIsShortcut(file);
  if (entry.kind === 'folder') return errors.imageIsFolder(file);
  if (entry.kind !== 'image') return errors.imageType(file, Object.keys(MEDIA_TYPES));
  if (entry.md5 === null) return errors.imageWithoutChecksum(file);
  if (entry.size !== null && entry.size > op.limits.maxMediaBytes) {
    return errors.imageTooLarge(file, entry.size, op.limits.maxMediaBytes);
  }
  return null;
}
