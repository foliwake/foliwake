// The manifest of a `foliwake drive to-docs --tree … --upload` run: a local JSON file that records, for the new
// Drive root, the folder ID of each mirrored folder and, per Markdown file, its document and how its check went.
// It is written after every lesson (to a temporary file, then renamed), so a run stopped at any point resumes:
// a rerun skips the lessons marked `done` and tries the others again. It holds Drive IDs and paths only.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type ItemStatus = 'done' | 'differs' | 'cannot-carry' | 'failed';

export interface ManifestItem {
  status: ItemStatus;
  /** the page path the rules give it */
  page: string;
  folderId: string | null;
  documentId: string | null;
  /** why it is not done (the first problem or difference, or Google's error) */
  detail: string | null;
  /** ISO time of the last attempt */
  at: string;
}

export interface Manifest {
  version: 1;
  /** the Drive folder ID of the new root (--to) */
  to: string;
  /** the folder under it that mirrors the tree (the source's `subfolder`, e.g. Georgia) */
  subfolder: string;
  /** folder path inside the tree ('' for the tree itself) → Drive folder ID */
  folders: Record<string, string>;
  /** Markdown file path inside the tree → its document */
  items: Record<string, ManifestItem>;
}

/** The manifest at `file`, or a new one; refused when it belongs to another root or subfolder. */
export async function loadManifest(file: string, to: string, subfolder: string): Promise<Manifest> {
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (text === null) return { version: 1, to, subfolder, folders: {}, items: {} };
  const manifest = JSON.parse(text) as Manifest;
  if (manifest.version !== 1 || typeof manifest.items !== 'object' || typeof manifest.folders !== 'object') {
    throw new Error(`${file} is not a to-docs manifest`);
  }
  if (manifest.to !== to || manifest.subfolder !== subfolder) {
    const was = `--to ${manifest.to}, subfolder "${manifest.subfolder}"`;
    throw new Error(`${file} records another upload (${was}); pass --manifest <another file> for a new root`);
  }
  return manifest;
}

/** Writes the manifest whole (temporary file, then rename: a stopped run never leaves half a file). */
export async function saveManifest(file: string, manifest: Manifest): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`);
  await rename(temporary, file);
}
