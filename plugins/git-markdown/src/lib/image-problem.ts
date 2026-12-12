// Why an image a page references cannot be read from the pinned commit: a submodule or symbolic link on the
// way, a missing file (with a case-insensitive suggestion), a folder, a link, a hidden path, an LFS pointer or
// a file over the media limit. Every check uses the pinned listing; nothing is guessed from a file system.
import type { OperationContext, RepositoryEntry } from 'foliwake/plugin-api';

import { isHidden, MODE_LINK } from './paths.js';
import type { Index, ItemProblem } from './scan-types.js';

/** The problem of a parent folder on the way to `file`: a submodule or a file (a link or not), or null. */
function parentProblem(
  index: Index,
  handle: string,
  file: string,
  repoPath: (relative: string) => string,
): ItemProblem | null {
  const segments = handle.split('/');
  // Parent folders: a submodule or a symbolic link on the way is never entered.
  for (let i = 1; i < segments.length; i += 1) {
    const parent = segments.slice(0, i).join('/');
    const entry = index.byPath.get(parent);
    if (entry?.type === 'commit') {
      const message = `${file} is inside the Git submodule ${repoPath(parent)}; submodules are not read`;
      return {
        code: 'SOURCE_UNSUPPORTED',
        message,
        fix: 'Move the image into this repository (outside the submodule).',
      };
    }
    if (entry?.type === 'blob') {
      if (entry.mode === MODE_LINK) {
        const message = `${file} goes through the symbolic link ${repoPath(parent)}; links are not followed`;
        return { code: 'CONTENT_IMAGE_NOT_FOUND', message, fix: 'Reference the image at its real location.' };
      }
      const message = `${file} does not exist at commit ${index.pin.commit} (${repoPath(parent)} is a file)`;
      return { code: 'CONTENT_IMAGE_NOT_FOUND', message, fix: 'Correct the image reference.' };
    }
  }
  return null;
}

/** The problem of an image path with no entry, with a suggestion when only the case differs. */
function missingProblem(index: Index, handle: string, file: string, repoPath: (relative: string) => string) {
  const lower = handle.toLowerCase();
  const near = [...index.byPath.keys()].find((p) => p.toLowerCase() === lower);
  const message = `${file} does not exist at commit ${index.pin.commit} (names are case-sensitive)`;
  const fix =
    near === undefined
      ? 'Add the image to the repository or correct the reference.'
      : `Did you mean ${repoPath(near)}? Names are case-sensitive.`;
  return { code: 'CONTENT_IMAGE_NOT_FOUND', message, fix };
}

/** The problem of the image's own entry, or null when it can be read. */
function entryProblem(entry: RepositoryEntry, handle: string, file: string, op: OperationContext): ItemProblem | null {
  if (entry.type === 'commit') {
    return {
      code: 'SOURCE_UNSUPPORTED',
      message: `${file} is a Git submodule, not an image`,
      fix: 'Reference an image file of this repository.',
    };
  }
  if (entry.type === 'tree') {
    return {
      code: 'CONTENT_IMAGE_NOT_FOUND',
      message: `${file} is a folder, not an image`,
      fix: 'Correct the image reference.',
    };
  }
  if (entry.mode === MODE_LINK) {
    const message = `${file} is a symbolic link; links are not followed`;
    return { code: 'CONTENT_IMAGE_NOT_FOUND', message, fix: 'Replace the link with the image file itself.' };
  }
  if (isHidden(handle)) {
    const message = `${file} is excluded by the connector policy: a file or folder name starting with "." is not read`;
    return {
      code: 'SOURCE_UNSUPPORTED',
      message,
      fix: 'Move the image to a path without a name that starts with ".".',
    };
  }
  if (entry.lfsPointer === true) {
    const message = `${file} is a Git LFS pointer; LFS content is not supported`;
    return { code: 'SOURCE_UNSUPPORTED', message, fix: 'Store the image directly in Git (not in LFS).' };
  }
  if (entry.size !== null && entry.size > op.limits.maxMediaBytes) {
    const message = `${file} has ${entry.size} bytes (limit ${op.limits.maxMediaBytes})`;
    return { code: 'SOURCE_LIMIT_EXCEEDED', message, fix: 'Use a smaller image.' };
  }
  return null;
}

/**
 * Why an image reference cannot be read, or null when it names a readable image of the pinned folder.
 * @param handle folder-relative image path
 */
export function imageProblem(
  index: Index,
  handle: string,
  op: OperationContext,
  repoPath: (relative: string) => string,
): ItemProblem | null {
  const file = repoPath(handle);
  const parent = parentProblem(index, handle, file, repoPath);
  if (parent) return parent;
  const entry = index.byPath.get(handle);
  if (!entry) return missingProblem(index, handle, file, repoPath);
  return entryProblem(entry, handle, file, op);
}
