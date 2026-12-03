// Validation of an accepted state, moved from index.ts: `buildSite` (validation only) on a private snapshot of the
// accepted bytes, so diagnostics always describe exactly the bytes behind `sourceDigest`.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildSite } from '../content/index.js';
import type { Diagnostic } from '../content/diagnostics.js';
import { compareText } from './scan.js';
import type { FileState, IdCollision, IndexState, Observation } from './source-types.js';

function readFailedDiagnostic(file: string, code: string): Diagnostic {
  return {
    code: 'CONTENT_READ_FAILED',
    severity: 'error',
    file,
    line: 1,
    column: 1,
    component: null,
    field: null,
    message: `The file cannot be read (${code}).`,
    fix: 'Check that the file exists and is readable.',
  };
}

function freezeState(state: FileState): Readonly<FileState> {
  return Object.freeze({ ...state, diagnostics: Object.freeze(state.diagnostics.map((d) => Object.freeze({ ...d }))) });
}

/**
 * Snapshot layout that reproduces `path.relative(cwd, contentRoot)` inside a
 * temporary directory, so file names in diagnostics are identical to the real
 * ones (cwd-relative).
 */
function snapshotLayout(base: string, cwd: string, contentRoot: string): { snapCwd: string; snapRoot: string } {
  const relative = path.relative(cwd, contentRoot);
  const ups = relative.split(path.sep).filter((segment) => segment === '..').length;
  const snapCwd = path.join(base, ...Array.from({ length: ups }, () => '_'), 'cwd');
  const snapRoot = path.resolve(snapCwd, relative || '.');
  if (snapRoot !== base && !snapRoot.startsWith(base + path.sep)) {
    throw new Error('createContentSource: unsupported cwd/contentRoot layout');
  }
  return { snapCwd, snapRoot };
}

/** What validation reads from the source: its working directory, content root and file naming. */
export interface ValidateCore {
  workDir: string;
  root: string;
  fileOf: (relative: string) => string;
}

export function validateStep(core: ValidateCore) {
  const { workDir, root, fileOf } = core;

  /** Validates an accepted state with buildSite on a private snapshot of its bytes. */
  async function validate(state: Map<string, Observation>): Promise<IndexState> {
    const base = await mkdtemp(path.join(os.tmpdir(), 'content-source-'));
    try {
      const { snapCwd, snapRoot } = snapshotLayout(base, workDir, root);
      await mkdir(snapRoot, { recursive: true });
      for (const [relative, observation] of state) {
        if (observation.kind !== 'file') continue;
        const target = path.join(snapRoot, ...relative.split('/'));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, observation.bytes);
      }
      const site = await buildSite({ cwd: snapCwd, contentRoot: snapRoot, renderPages: () => false });
      const bySource = new Map(site.pages.map((page) => [page.source, page]));

      const files = new Map<string, Readonly<FileState>>();
      for (const relative of [...state.keys()].sort(compareText)) {
        const observation = state.get(relative);
        if (observation === undefined) continue; // a key of state
        const file = fileOf(relative);
        if (observation.kind === 'error') {
          files.set(
            file,
            freezeState({
              id: null,
              path: null,
              title: null,
              file,
              sourceDigest: null,
              status: 'error',
              diagnostics: [readFailedDiagnostic(file, observation.code)],
            }),
          );
          continue;
        }
        const page = bySource.get(relative);
        const diagnostics = page ? page.diagnostics : [readFailedDiagnostic(file, 'missing from validation')];
        const status = diagnostics.some((d) => d.severity === 'error') || !page || page.id === null ? 'error' : 'ok';
        files.set(
          file,
          freezeState({
            id: page?.id ?? null,
            path: page?.path ?? null,
            title: page?.title ?? null,
            file,
            // 'missing' is never in an accepted state
            sourceDigest: observation.kind === 'file' ? observation.digest : null,
            status,
            diagnostics,
          }),
        );
      }

      const { pages, collisions } = pagesOf(files);
      return { pages, files, collisions, generation: 0 };
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }

  return validate;
}

// Pages by id (the first file wins) and the ids claimed by more than one file.
function pagesOf(files: Map<string, Readonly<FileState>>): {
  pages: Map<string, Readonly<FileState>>;
  collisions: Array<Readonly<IdCollision>>;
} {
  const byId = new Map<string, Array<Readonly<FileState>>>();
  for (const state of files.values()) {
    if (state.id === null) continue;
    let group = byId.get(state.id);
    if (!group) {
      group = [];
      byId.set(state.id, group);
    }
    group.push(state);
  }
  const pages = new Map<string, Readonly<FileState>>();
  const collisions: Array<Readonly<IdCollision>> = [];
  for (const id of [...byId.keys()].sort(compareText)) {
    const group = byId.get(id); // already sorted by file
    if (!group) continue; // a key of byId
    pages.set(id, group[0]);
    if (group.length > 1) collisions.push(Object.freeze({ id, files: Object.freeze(group.map((s) => s.file)) }));
  }
  return { pages, collisions };
}
