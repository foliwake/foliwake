// `export`: copies a run's results to a folder of the caller's choice (the private results repository, once
// it exists): the manifest, the results, the report and the raw series. Never the data snapshots, the project
// folder, the compose environment or the token. Explicit only; nothing uploads by itself.
import { copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { runDirOf } from './context.mjs';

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

/** Copies the exported files of run `id` into `<to>/<id>/`; returns the list of copied files. */
export async function exportRun(id, to) {
  const from = runDirOf(id);
  const target = path.join(path.resolve(to), id);
  await mkdir(target, { recursive: true });
  const copied = [];
  for (const name of EXPORTED) {
    const exists = await stat(path.join(from, name)).then(
      () => true,
      () => false,
    );
    if (!exists) continue;
    await copyFile(path.join(from, name), path.join(target, name));
    copied.push(path.join(target, name));
  }
  return copied.join('\n');
}
