// Data files of a git-markdown page (a site with the `files` setting only): GeoJSON, MP3 and the text types the
// site allows, an MP3's narration sidecar, the companion record `<file>.companions.json` and the companion files
// it names. Which files, in which order, their media types and their size limits all come from the engine's
// plugin helpers (the same rules as local-markdown); this module only answers them from the pinned commit.
//
// The engine downloads them only when create() was told the site's data extensions (SessionContext
// `dataExtensions`): a site without the setting downloads and offers exactly what it did before.
import type { RepositoryAccess, RepositoryEntry } from 'foliwake/plugin-api';
import {
  type DataMediaFile,
  dataDownloadExtensions,
  dataLimitOf,
  dataMaxBytesOf,
  dataMediaFiles,
} from 'foliwake/plugin-helpers';

import type { FileWords } from './file-problem.js';
import { isLfsPointer, MODE_LINK } from './paths.js';
import type { ItemProblem } from './scan-types.js';

/** The extensions the engine downloads for data files; empty when the site has none. */
export const dataIncludeExtensions = dataDownloadExtensions;

type ByPath = Map<string, RepositoryEntry>;

/**
 * Whether the pinned folder has an entry at exactly this path that the page brings along: a file, but also a
 * symbolic link or a submodule. Those are offered too and never followed: readMedia refuses them with the data
 * file's code, so a record or sidecar the source cannot read is an error of the page, never silently left out.
 * Only a folder (or nothing) counts as absent.
 */
export function isPresent(byPath: ByPath, relative: string): boolean {
  const entry = byPath.get(relative);
  return entry !== undefined && entry.type !== 'tree';
}

/** A regular file (no link, no submodule): the only kind of record that is read here. */
const isRegular = (entry: RepositoryEntry): boolean => entry.type === 'blob' && entry.mode !== MODE_LINK;

const isRetryable = (error: unknown): boolean =>
  error instanceof Error && 'retryable' in error && error.retryable === true;

/**
 * The bytes of a companion record within its size limit, or null when they are not read here (too large, an LFS
 * pointer, a file the engine refuses): readMedia of the record then reports why. A retryable failure is thrown.
 */
async function readRecord(repository: RepositoryAccess, byPath: ByPath, record: string): Promise<Uint8Array | null> {
  const limit = dataMaxBytesOf(record) ?? 0;
  const entry = byPath.get(record);
  if (!entry || !isRegular(entry) || entry.lfsPointer === true) return null;
  if (entry.size !== null && entry.size > limit) return null;
  try {
    const bytes = await repository.read(record, limit);
    return isLfsPointer(bytes) ? null : bytes;
  } catch (error) {
    if (isRetryable(error)) throw error;
    return null;
  }
}

/** The data files of a page, in the order the engine accepts them (plugin-helpers dataMediaFiles). */
export function dataFilesOf(
  page: { bytes: Uint8Array; path: string },
  options: { dataExtensions: readonly string[] | null; authoringDefault: string | null; reserved: readonly string[] },
  tree: { repository: RepositoryAccess; byPath: ByPath },
): Promise<DataMediaFile[]> {
  const access = {
    exists: async (relative: string) => isPresent(tree.byPath, relative),
    readRecord: (record: string) => readRecord(tree.repository, tree.byPath, record),
  };
  return dataMediaFiles(page.bytes, page.path, options, access);
}

/**
 * The refusal of a data file of `size` bytes, or null when it fits (plugin-helpers dataLimitOf: the class limit,
 * CONTENT_DATA_TOO_LARGE, or the job's media limit, SOURCE_LIMIT_EXCEEDED).
 */
export function dataSizeProblem(file: string, handle: string, size: number, maxMediaBytes: number): ItemProblem | null {
  const limit = dataLimitOf(handle, maxMediaBytes);
  if (size <= limit.bytes) return null;
  return { code: limit.code, message: `${file} has ${size} bytes (limit ${limit.bytes})`, fix: null };
}

/** A data file, record, sidecar or companion: CONTENT_DATA_NOT_FOUND and the size limits above. */
export function dataWords(maxMediaBytes: number): FileWords {
  return {
    noun: 'data file',
    article: 'a data file',
    file: 'data file',
    notFound: 'CONTENT_DATA_NOT_FOUND',
    sizeProblem: (file, handle, size) => dataSizeProblem(file, handle, size, maxMediaBytes),
  };
}
