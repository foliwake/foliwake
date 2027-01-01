// Indexing the pinned folder of a git-markdown session: the commit is pinned once, then every Markdown file of
// its tree becomes a page candidate with its native ID (the front-matter `id`) from the engine's verified copy.
// A file that cannot be a page (unsafe name, too long, a link, an LFS pointer, too large, no valid id) still
// appears with its problem, so it is reported, never dropped. Hidden Markdown files are not pages.
import type { OperationContext, RepositoryAccess, RepositoryEntry } from 'foliwake/plugin-api';
import { frontMatterId, isValidPageId } from 'foliwake/plugin-helpers';

import { isArtFolderPath } from './art-keys.js';
import { committedArtWarning, type DriveArt } from './drive-art.js';
import { isRepositoryFailure } from './failures.js';
import { isHidden, isLfsPointer, MAX_PATH, MODE_LINK, pseudoId, safeRelativePath } from './paths.js';
import type { Index, ItemProblem, PageItem } from './scan-types.js';
import type { SessionTools } from './session-tools.js';

const UNSAFE_NAME = 'the file name is not a safe path (not UTF-8, a backslash or control characters)';
const LFS_FIX = 'Store the Markdown file directly in Git (not in LFS).';
const ID_FIX = 'Add an `id:` line with lowercase letters, digits and hyphens.';

/** What indexing collects while it walks the tree. */
type Walk = {
  byPath: Map<string, RepositoryEntry>;
  collectionDocuments: Map<string, RepositoryEntry>;
  submodules: string[];
  pages: PageItem[];
  committedArt: string[];
  hiddenPages: number;
};

/** Why a Markdown entry cannot be read as a page before its bytes are read, or null. */
function entryProblem(entry: RepositoryEntry, file: string, op: OperationContext): [string, ItemProblem] | null {
  if (entry.rawPathBase64 !== null || !safeRelativePath(entry.path)) {
    return [
      'file',
      { code: 'SOURCE_UNSUPPORTED', message: `${JSON.stringify(file)}: ${UNSAFE_NAME}`, fix: 'Rename the file.' },
    ];
  }
  if (file.length > MAX_PATH) {
    const message = `a Markdown file path is longer than ${MAX_PATH} characters`;
    return ['file', { code: 'SOURCE_UNSUPPORTED', message, fix: 'Use a shorter path.' }];
  }
  if (entry.mode === MODE_LINK) {
    const message = `${file} is a symbolic link; links are not followed`;
    return ['link', { code: 'SOURCE_UNSUPPORTED', message, fix: 'Replace the link with the file itself.' }];
  }
  if (entry.lfsPointer === true) return ['file', lfsProblem(file)];
  if (entry.size !== null && entry.size > op.limits.maxPageBytes) {
    const message = `${file} has ${entry.size} bytes (limit ${op.limits.maxPageBytes})`;
    return ['file', { code: 'SOURCE_LIMIT_EXCEEDED', message, fix: null }];
  }
  return null;
}

const lfsProblem = (file: string): ItemProblem => ({
  code: 'SOURCE_UNSUPPORTED',
  message: `${file} is a Git LFS pointer; LFS content is not supported`,
  fix: LFS_FIX,
});

/** The page candidate of one readable Markdown entry (its bytes read from the engine's copy). */
async function readCandidate(
  repository: RepositoryAccess,
  op: OperationContext,
  entry: RepositoryEntry,
  file: string,
): Promise<{ nativeId: string; bytes: Uint8Array } | [string, ItemProblem]> {
  let bytes: Uint8Array;
  try {
    bytes = await repository.read(entry.path, op.limits.maxPageBytes);
  } catch (error) {
    // A retryable failure (e.g. a corrupt stored object) fails the scan as it is; anything else is this file's problem.
    if (!isRepositoryFailure(error) || error.retryable) throw error;
    return ['file', { code: error.code, message: `${file}: ${error.message}`, fix: null }];
  }
  if (isLfsPointer(bytes)) return ['file', lfsProblem(file)];
  const id = frontMatterId(bytes);
  if (isValidPageId(id)) return { nativeId: id, bytes };
  // A file without a valid id still appears, so it is reported, never dropped.
  const message = `${file} has no valid front-matter \`id\`; the id is the page's stable identity`;
  return ['file', { code: 'CONTENT_ID_INVALID', message, fix: ID_FIX }];
}

/** Adds one tree entry to the walk: a submodule, a page candidate, or nothing. */
async function addEntry(
  walk: Walk,
  entry: RepositoryEntry,
  index: number,
  context: { repository: RepositoryAccess; op: OperationContext; tools: SessionTools; driveArt: DriveArt | null },
): Promise<void> {
  const { repository, op, tools, driveArt } = context;
  if (tools.collectionDocumentRoot(entry.path)) {
    if (!isHidden(entry.path)) walk.collectionDocuments.set(entry.path, entry);
    return;
  }
  walk.byPath.set(entry.path, entry);
  const reserved = entry.path.startsWith(`${driveArt?.prefix}/`) || isArtFolderPath(entry.path);
  if (driveArt && entry.type === 'blob' && reserved) walk.committedArt.push(entry.path);
  if (entry.type === 'commit') {
    walk.submodules.push(entry.path);
    return;
  }
  if (entry.type !== 'blob' || !entry.path.endsWith('.md')) return;
  if (isHidden(entry.path)) {
    walk.hiddenPages += 1;
    return;
  }
  const file = tools.repoPath(entry.path);
  const addProblem = ([kind, problem]: [string, ItemProblem]) => {
    const nativeId = pseudoId(kind, entry.path, index);
    walk.pages.push({ nativeId, path: entry.path, file, problem, bytes: null });
  };
  const early = entryProblem(entry, file, op);
  if (early) return addProblem(early);
  const read = await readCandidate(repository, op, entry, file);
  if (Array.isArray(read)) return addProblem(read);
  walk.pages.push({ nativeId: read.nativeId, path: entry.path, file, problem: null, bytes: read.bytes });
}

/** The log lines of an indexed folder: submodules, committed art, and the pinned summary. */
function logIndex(walk: Walk, index: Index, op: OperationContext, tools: SessionTools, driveArt: DriveArt | null) {
  const { sourceId, redact, repoPath, target } = tools;
  for (const submodule of walk.submodules) {
    const message = `${repoPath(submodule)} is a Git submodule; it is not read (an image inside it is an error)`;
    op.logger.warn(redact(`git-markdown ${sourceId}: ${message}`));
  }
  const ignoredArt = driveArt ? committedArtWarning(driveArt.prefix, walk.committedArt, repoPath) : null;
  if (ignoredArt) op.logger.warn(redact(`git-markdown ${sourceId}: ${ignoredArt}`));
  const { pin } = index;
  const counts =
    `${walk.pages.length} Markdown file(s), ${walk.hiddenPages} hidden skipped, ` +
    `${walk.submodules.length} submodule(s)`;
  const pinned = `${target} pinned at ${pin.commit} (${pin.provider}, tree ${pin.treeOid})`;
  op.logger.info(redact(`git-markdown ${sourceId}: ${pinned}; ${counts}`));
}

/**
 * Pins the session's commit and indexes its folder: pages and their native IDs, read from the engine's
 * verified copy. Repository failures are thrown unchanged.
 */
export async function indexFolder(
  repository: RepositoryAccess,
  op: OperationContext,
  tools: SessionTools,
  driveArt: DriveArt | null,
): Promise<Index> {
  const pin = await repository.pin();
  const entries = await repository.entries();
  const walk: Walk = {
    byPath: new Map(),
    collectionDocuments: new Map(),
    submodules: [],
    pages: [],
    committedArt: [],
    hiddenPages: 0,
  };
  const context = { repository, op, tools, driveArt };
  for (const [index, entry] of entries.entries()) {
    await addEntry(walk, entry, index, context);
  }
  const indexed = {
    pin,
    byPath: walk.byPath,
    collectionDocuments: walk.collectionDocuments,
    submodules: walk.submodules,
    pages: walk.pages,
  };
  logIndex(walk, indexed, op, tools, driveArt);
  return indexed;
}
