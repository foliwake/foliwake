// `export`: copies a run's results to a folder of the caller's choice (the private results repository, once
// it exists): the manifest, the results, the report and the raw series. Never the data snapshots, the project
// folder, the compose environment or the token. Explicit only; nothing uploads by itself.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { runDirOf } from './context.mjs';
import { withRunLock } from './run-lock.mjs';
import { mismatched } from './summary-set.mjs';

const EXPORTED = [
  'run.json',
  'plan.json',
  'results.json',
  'report.md',
  'measure.json',
  'series.jsonl',
  'phases.jsonl',
  'progress.log',
];

/** The bytes of every exported file the run has: name → bytes. */
async function readExported(dir) {
  const set = {};
  for (const name of EXPORTED) {
    const bytes = await readFile(path.join(dir, name)).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (bytes) set[name] = bytes;
  }
  return set;
}

async function exportLocked(id, to) {
  const set = await readExported(runDirOf(id));
  const other = mismatched(set);
  if (other.length) {
    const files = other.join(', ');
    throw new Error(`refusing export: ${files} missing or of another measurement than measure.json; run \`report\``);
  }
  const target = path.join(path.resolve(to), id);
  await mkdir(target, { recursive: true });
  for (const [name, bytes] of Object.entries(set)) await writeFile(path.join(target, name), bytes);
  return Object.keys(set)
    .map((name) => path.join(target, name))
    .join('\n');
}

/**
 * Copies the exported files of run `id` into `<to>/<id>/`; returns the list of copied files. Refuses, before
 * it copies anything, a set whose summaries describe another measurement than its raw samples.
 */
export function exportRun(id, to) {
  return withRunLock(runDirOf(id), 'export', () => exportLocked(id, to));
}
