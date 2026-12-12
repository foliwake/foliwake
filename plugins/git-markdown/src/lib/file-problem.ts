// Why a file a page references cannot be read from the pinned commit: a submodule or symbolic link on the way,
// a missing file (with a case-insensitive suggestion), a folder, a link, a hidden path, an LFS pointer or a file
// over its size limit. Images and data files share the checks; FileWords names the file in messages and fixes.
// Every check uses the pinned listing; nothing is guessed from a file system.
import type { OperationContext, RepositoryEntry } from 'foliwake/plugin-api';

import { isHidden, MODE_LINK } from './paths.js';
import type { Index, ItemProblem } from './scan-types.js';

/** How the checks name one kind of file, its not-found code and its size check. */
export interface FileWords {
  /** "image" */
  noun: string;
  /** "an image" */
  article: string;
  /** "image file" */
  file: string;
  /** The code of a missing file. */
  notFound: string;
  sizeProblem(file: string, handle: string, size: number): ItemProblem | null;
}

type RepoPath = (relative: string) => string;

/** An image: CONTENT_IMAGE_NOT_FOUND and the job's media limit. */
export function imageWords(op: OperationContext): FileWords {
  return {
    noun: 'image',
    article: 'an image',
    file: 'image file',
    notFound: 'CONTENT_IMAGE_NOT_FOUND',
    sizeProblem: (file, _handle, size) => {
      const limit = op.limits.maxMediaBytes;
      if (size <= limit) return null;
      return {
        code: 'SOURCE_LIMIT_EXCEEDED',
        message: `${file} has ${size} bytes (limit ${limit})`,
        fix: 'Use a smaller image.',
      };
    },
  };
}

/** The problem of a parent folder on the way to `file`: a submodule or a file (a link or not), or null. */
function parentProblem(index: Index, handle: string, words: FileWords, repoPath: RepoPath): ItemProblem | null {
  const file = repoPath(handle);
  const segments = handle.split('/');
  // Parent folders: a submodule or a symbolic link on the way is never entered.
  for (let i = 1; i < segments.length; i += 1) {
    const parent = segments.slice(0, i).join('/');
    const entry = index.byPath.get(parent);
    const shown = repoPath(parent);
    if (entry?.type === 'commit') {
      const message = `${file} is inside the Git submodule ${shown}; submodules are not read`;
      return {
        code: 'SOURCE_UNSUPPORTED',
        message,
        fix: `Move the ${words.noun} into this repository (outside the submodule).`,
      };
    }
    if (entry?.type === 'blob') {
      if (entry.mode === MODE_LINK) {
        const message = `${file} goes through the symbolic link ${shown}; links are not followed`;
        return { code: words.notFound, message, fix: `Reference the ${words.noun} at its real location.` };
      }
      const message = `${file} does not exist at commit ${index.pin.commit} (${shown} is a file)`;
      return { code: words.notFound, message, fix: `Correct the ${words.noun} reference.` };
    }
  }
  return null;
}

/** The problem of a path with no entry, with a suggestion when only the case differs. */
function missingProblem(index: Index, handle: string, words: FileWords, repoPath: RepoPath): ItemProblem {
  const lower = handle.toLowerCase();
  const near = [...index.byPath.keys()].find((p) => p.toLowerCase() === lower);
  const message = `${repoPath(handle)} does not exist at commit ${index.pin.commit} (names are case-sensitive)`;
  const fix =
    near === undefined
      ? `Add the ${words.noun} to the repository or correct the reference.`
      : `Did you mean ${repoPath(near)}? Names are case-sensitive.`;
  return { code: words.notFound, message, fix };
}

/** A path below a hidden name: the connector policy never reads it. */
function hiddenProblem(file: string, noun: string): ItemProblem {
  const message = `${file} is excluded by the connector policy: a file or folder name starting with "." is not read`;
  return {
    code: 'SOURCE_UNSUPPORTED',
    message,
    fix: `Move the ${noun} to a path without a name that starts with ".".`,
  };
}

/** A Git LFS pointer instead of the content. */
export function lfsProblem(file: string, noun: string): ItemProblem {
  const message = `${file} is a Git LFS pointer; LFS content is not supported`;
  return { code: 'SOURCE_UNSUPPORTED', message, fix: `Store the ${noun} directly in Git (not in LFS).` };
}

/** The problem of the file's own entry, or null when it can be read. */
function entryProblem(entry: RepositoryEntry, handle: string, file: string, words: FileWords): ItemProblem | null {
  if (entry.type === 'commit') {
    const fix = `Reference ${words.article} file of this repository.`;
    return { code: 'SOURCE_UNSUPPORTED', message: `${file} is a Git submodule, not ${words.article}`, fix };
  }
  if (entry.type === 'tree') {
    const fix = `Correct the ${words.noun} reference.`;
    return { code: words.notFound, message: `${file} is a folder, not ${words.article}`, fix };
  }
  if (entry.mode === MODE_LINK) {
    const message = `${file} is a symbolic link; links are not followed`;
    return { code: words.notFound, message, fix: `Replace the link with the ${words.file} itself.` };
  }
  if (isHidden(handle)) return hiddenProblem(file, words.noun);
  if (entry.lfsPointer === true) return lfsProblem(file, words.noun);
  return entry.size === null ? null : words.sizeProblem(file, handle, entry.size);
}

/**
 * Why a file reference cannot be read, or null when it names a readable file of the pinned folder.
 * @param handle folder-relative path
 */
export function fileProblem(index: Index, handle: string, words: FileWords, repoPath: RepoPath): ItemProblem | null {
  const parent = parentProblem(index, handle, words, repoPath);
  if (parent) return parent;
  const entry = index.byPath.get(handle);
  if (!entry) return missingProblem(index, handle, words, repoPath);
  return entryProblem(entry, handle, repoPath(handle), words);
}
