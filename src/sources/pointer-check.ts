// The pointers of a sync's pages checked against the site's store, apart from how the pages were rendered
// (file-layer §4): a page the page cache gave back unchanged did not run its data provider, so this pass reads each
// pointer a page depends on again and asks the store about its blob, once per distinct blob per sync. A pointer
// that fails gives its page an error, so the snapshot is not selected (CONTENT_POINTER_*).
import path from 'node:path';

import type { PageResult } from '../content/page.js';
import { makeDiagnostic } from '../content/diagnostics.js';
import { type BlobLookup, type BlobState, blobStateProblem, declaredBlobOf, findBlob } from '../files/pointed.js';
import { pointerPathOf, readPointerFor } from '../files/pointer.js';
import type { DeclaredFile } from '../files/upload/declared.js';

/**
 * A lookup that asks the store once per declared blob (its key and its size), however many pages or rounds ask: two
 * pointers that name one hash with different sizes are two declarations, each held to the stored object's size.
 */
export function oncePerBlob(blobs: BlobLookup): BlobLookup {
  const asked = new Map<string, Promise<BlobState>>();
  return {
    find(file: DeclaredFile, signal?: AbortSignal) {
      const declaration = `${file.key} ${file.bytes}`;
      const known = asked.get(declaration) ?? findBlob(blobs, file, signal);
      asked.set(declaration, known);
      return known;
    },
  };
}

// The problem of one pointer-backed data file of a page, or null when its pointer and blob hold.
async function pointerProblem(filesDir: string, source: string, blobs: BlobLookup, signal?: AbortSignal) {
  const label = JSON.stringify(source);
  const pointerFile = path.join(filesDir, ...pointerPathOf(source).split('/'));
  const read = await readPointerFor(pointerFile, source, `${label}.ptr`);
  if (!read.ok) return read;
  const found = await blobs.find(declaredBlobOf(read.pointer, read.kind, read.format), signal);
  return blobStateProblem(found, label, read.pointer);
}

/** Adds an error to every page whose pointer-backed data file fails its pointer or store check. */
export async function checkPagePointers(
  pages: PageResult[],
  filesDir: string,
  blobs: BlobLookup,
  signal?: AbortSignal,
): Promise<void> {
  for (const page of pages) {
    for (const [source, file] of Object.entries(page.data ?? {})) {
      if (!file.pointer) continue;
      const problem = await pointerProblem(filesDir, source, blobs, signal);
      if (problem === null) continue;
      const { code, message, fix } = problem;
      page.diagnostics.push(makeDiagnostic({ code, file: page.source, message, fix }));
    }
  }
}
