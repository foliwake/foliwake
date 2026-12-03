// The local copy of a Drive art folder (`foliwake art pull`, ./art-pull.ts): its manifest and its
// file writes. Everything stays inside the target folder: every path is checked segment by segment
// (no symbolic link, no file where a folder is expected), files are written through a temporary
// name in the same folder and renamed, and only files the manifest says this command wrote are
// ever removed, and only while they still have the bytes it wrote (a local edit is kept).
import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** The manifest of the local copy, inside the target folder (a hidden name: never a page or image). */
export const MANIFEST_FILE = '.foliwake-art.json';
const MANIFEST_SCHEMA = 'foliwake-art-pull/1';

/** One file this command wrote: the Drive file and the SHA-256 of the bytes on disk. */
export interface ManifestEntry {
  id: string;
  sha256: string;
  md5: string | null;
  size: number;
  /** Found on disk with Drive's bytes, not written by this command: updated, never removed. */
  adopted?: true;
}

export interface ArtManifest {
  schema: typeof MANIFEST_SCHEMA;
  folderId: string;
  files: Record<string, ManifestEntry>;
}

export class ArtPathError extends Error {
  readonly code = 'ART_PULL_PATH';
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function entryOf(value: unknown): ManifestEntry | null {
  if (!isRecord(value)) return null;
  const { id, sha256, md5, size } = value;
  const shaOk = typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256);
  const md5Ok = md5 === null || (typeof md5 === 'string' && /^[0-9a-f]{32}$/.test(md5));
  if (typeof id !== 'string' || !shaOk || !md5Ok || !Number.isSafeInteger(size)) return null;
  return { id, sha256, md5, size: Number(size), ...(value.adopted === true ? { adopted: true as const } : {}) };
}

/** The manifest of `target` for `folderId`; an absent, unreadable or other folder's one is empty. */
export async function readArtManifest(target: string, folderId: string): Promise<ArtManifest> {
  const empty: ArtManifest = { schema: MANIFEST_SCHEMA, folderId, files: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path.join(target, MANIFEST_FILE), 'utf8'));
  } catch {
    return empty;
  }
  if (!isRecord(raw) || raw.schema !== MANIFEST_SCHEMA || !isRecord(raw.files)) return empty;
  if (raw.folderId !== folderId) return empty;
  const files: Record<string, ManifestEntry> = {};
  for (const [relative, value] of Object.entries(raw.files)) {
    const entry = entryOf(value);
    if (entry) files[relative] = entry;
  }
  return { ...empty, files };
}

export async function writeArtManifest(target: string, manifest: ArtManifest): Promise<void> {
  const sorted = Object.fromEntries(Object.entries(manifest.files).sort(([a], [b]) => (a < b ? -1 : 1)));
  const text = `${JSON.stringify({ ...manifest, files: sorted }, null, 2)}\n`;
  await writeAtomically(target, path.join(target, MANIFEST_FILE), new TextEncoder().encode(text));
}

/** The kind of an existing path, without following a link. */
async function kindOf(file: string): Promise<'missing' | 'file' | 'directory' | 'other'> {
  try {
    const stat = await lstat(file);
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

/**
 * The absolute path of `relative` inside `target`. Every folder on the way is a real folder (or
 * missing); the file itself is a regular file or missing. Throws ArtPathError otherwise.
 */
export async function placeOf(target: string, relative: string): Promise<string> {
  const segments = relative.split('/');
  const bad = segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('\\'));
  if (bad || path.isAbsolute(relative)) throw new ArtPathError(`${relative}: not a path inside the target folder`);
  let at = target;
  for (const [i, segment] of segments.entries()) {
    at = path.join(at, segment);
    const kind = await kindOf(at);
    const last = i === segments.length - 1;
    const fits = kind === 'missing' || kind === (last ? 'file' : 'directory');
    if (!fits) throw new ArtPathError(`${relative}: ${path.relative(target, at)} is not a ${last ? 'file' : 'folder'}`);
  }
  return at;
}

/**
 * The target must be a real folder or missing (then created): a symbolic link there would send every write and
 * removal elsewhere. Throws ArtPathError.
 */
export async function assertTargetFolder(target: string): Promise<void> {
  const kind = await kindOf(target);
  if (kind !== 'missing' && kind !== 'directory') {
    throw new ArtPathError(`${target} is not a folder (a symbolic link or a file); name a real folder with --to`);
  }
}

/** The SHA-256 of a regular file inside the target, or null when there is none. */
export async function localDigest(file: string): Promise<string | null> {
  if ((await kindOf(file)) !== 'file') return null;
  return sha256Of(await readFile(file));
}

/**
 * Writes `bytes` to `file` (inside `target`) through a temporary name in the same folder. With `expected`
 * (the SHA-256 the file had when it was checked, or null when it was absent), the place is checked again
 * right before the replacement: a folder on the way that became a link, or a file saved meanwhile, is left
 * alone ('changed'); a file that was absent is created only if it still is (a hard link, never a replace).
 */
export async function writeAtomically(
  target: string,
  file: string,
  bytes: Uint8Array,
  expected?: string | null,
): Promise<'written' | 'changed'> {
  const folder = path.dirname(file);
  if (path.relative(target, folder).startsWith('..')) throw new ArtPathError(`${file}: outside the target folder`);
  await mkdir(folder, { recursive: true });
  const temporary = path.join(folder, `.${path.basename(file)}.${randomBytes(6).toString('hex')}.part`);
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    if (expected === undefined) await rename(temporary, file);
    else if (!(await stillAsChecked(target, file, expected))) return 'changed';
    else if (expected === null) return await createOnly(temporary, file);
    else await rename(temporary, file);
    return 'written';
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Whether the place is still inside the target and the file still has the checked digest. */
async function stillAsChecked(target: string, file: string, expected: string | null): Promise<boolean> {
  const relative = path.relative(target, file).split(path.sep).join('/');
  const place = await placeOf(target, relative).catch(() => null);
  return place !== null && (await localDigest(place)) === expected;
}

/** Creates `file` from `temporary` only when there is still no file: 'changed' when one appeared. */
async function createOnly(temporary: string, file: string): Promise<'written' | 'changed'> {
  try {
    await link(temporary, file);
    return 'written';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'changed';
    throw error;
  }
}

/** Removes a file this command wrote when it still has the bytes it wrote; false when it was kept. */
export async function removeIfUnchanged(file: string, sha256: string): Promise<boolean> {
  const now = await localDigest(file);
  if (now === null) return true;
  if (now !== sha256) return false;
  await rm(file);
  return true;
}
