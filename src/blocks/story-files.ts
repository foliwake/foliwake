// The output folder of `foliwake blocks render` (stories.ts) is owned by the
// command as a whole: Foliwake owns this
// folder; do not put your own files in it.
//
// - A folder is claimed when it is new or empty; a non-empty folder must carry
//   the command's marker file (MARKER) and a well-formed manifest, else it is
//   refused and nothing changes.
// - Every run builds the complete output in a fresh sibling folder, then swaps
//   it in: the old folder is renamed aside, the new one renamed into place, the
//   old one removed. No single file is ever deleted or overwritten because a
//   manifest lists it.
// - The folder and its parents inside the code folder are never links, and the
//   marker and manifest are regular files.
// - One run at a time per folder (withOutputLock, output-lock.ts): recovery and
//   installation happen under its lock, so a leftover is never a live run's folder.
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { lockOutput } from './output-lock.js';

export const MANIFEST = 'manifest.json';
/** The marker of a folder written by `foliwake blocks render`. */
export const MARKER = '.foliwake-blocks-render';
const MARKER_TEXT = 'This folder is written by `foliwake blocks render` and replaced as a whole on every run.\nFoliwake owns this folder; do not put your own files in it.\n';

/** The only paths a run writes: the index, block-kit and its lit-html (and the previous kit), `<block>.stories.js`, `<block>/<example>.html|json`. */
const OUTPUT_FILE = /^(?:manifest\.json|_foliwake\/(?:block-kit|lit-html)\.js|[a-z][a-z0-9-]*\.stories\.js|[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*\.(?:html|json))$/;
const DIGEST = /^[0-9a-f]{64}$/;

/** The output folder cannot be used; nothing was changed. */
export class OutputRefused extends Error {}

/** sha-256 of a written file, recorded in the manifest (a record of the run, not a proof of ownership). */
export function digestOf(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

async function kind(absolute: string): Promise<'missing' | 'file' | 'directory' | 'link' | 'other'> {
  try {
    const info = await lstat(absolute);
    return info.isSymbolicLink() ? 'link' : info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

const STRANDED = (name: string): RegExp => new RegExp(`^\\.${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(new|old)-[0-9a-f]{12}$`);

/** Whether `child` is `parent` or below it, by path segments (a folder named `..cache` is below). */
function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * The real path of the output folder: from the real code folder (an output inside
 * it) or the real deepest folder that holds both (an output elsewhere), every
 * step down to the output must be a folder, not a link or a file. The code folder can never be
 * the output folder or inside it.
 */
async function resolveTarget(codeRoot: string, outDir: string): Promise<string> {
  if (isWithin(outDir, codeRoot)) throw new OutputRefused(`${outDir} contains the code folder; choose an output folder inside it or elsewhere`);
  // Checked from the deepest folder that also holds the code folder: its own path is the project's.
  let base = codeRoot;
  while (!isWithin(base, outDir)) base = path.dirname(base);
  const parts = path.relative(base, outDir).split(path.sep);
  const realBase = await realpath(base);
  for (let n = 1; n <= parts.length; n += 1) {
    const step = path.join(realBase, ...parts.slice(0, n));
    const found = await kind(step);
    if (found === 'missing') break;
    if (found !== 'directory') throw new OutputRefused(`${path.join(base, ...parts.slice(0, n))} is not a folder (a link or a file); nothing was changed`);
  }
  return path.join(realBase, ...parts);
}

/**
 * Finishes a run that stopped between its renames: a missing output folder
 * gets its set-aside copy back; other leftovers of the command (with its
 * marker, or empty) are removed. Anything else of that name is left alone.
 */
async function recoverStranded(target: string): Promise<void> {
  const parent = path.dirname(target);
  const pattern = STRANDED(path.basename(target));
  const names = (await readdir(parent).catch(() => [] as string[])).filter((name) => pattern.test(name)).sort();
  const ours = async (dir: string): Promise<boolean> => (await kind(dir)) === 'directory' && ((await kind(path.join(dir, MARKER))) === 'file' || (await readdir(dir)).length === 0);
  for (const name of names.filter((n) => n.includes('.old-')).reverse()) {
    const dir = path.join(parent, name);
    if ((await kind(target)) === 'missing' && (await ours(dir))) await rename(dir, target);
  }
  for (const name of names) {
    const dir = path.join(parent, name);
    if ((await kind(dir)) !== 'missing' && (await ours(dir))) await rm(dir, { recursive: true, force: true });
  }
}

/** Checks that `outDir` may be (re)written; throws OutputRefused when it is not the command's. */
export async function claimOutput(codeRoot: string, requested: string, { recover = true }: { recover?: boolean } = {}): Promise<void> {
  const outDir = await resolveTarget(codeRoot, requested);
  if (recover) await recoverStranded(outDir);
  if ((await kind(outDir)) === 'missing' || (await readdir(outDir)).length === 0) return;
  const foreign = new OutputRefused(`${outDir} is not empty and was not written by \`foliwake blocks render\` (no ${MARKER}); choose an empty or new folder with --out. Foliwake owns that folder as a whole.`);
  if ((await kind(path.join(outDir, MARKER))) !== 'file' || (await kind(path.join(outDir, MANIFEST))) !== 'file') throw foreign;
  let manifest: { schema?: unknown; files?: unknown; digests?: unknown };
  try {
    manifest = JSON.parse(await readFile(path.join(outDir, MANIFEST), 'utf8')) as typeof manifest;
  } catch {
    throw foreign;
  }
  const digests = manifest.digests !== null && typeof manifest.digests === 'object' && !Array.isArray(manifest.digests) ? (manifest.digests as Record<string, unknown>) : null;
  if (manifest.schema !== 'foliwake-block-stories/1' || !Array.isArray(manifest.files) || digests === null) throw foreign;
  for (const file of manifest.files) {
    if (typeof file !== 'string' || !OUTPUT_FILE.test(file)) throw new OutputRefused(`${MANIFEST} in ${outDir} lists ${JSON.stringify(file)}, not a file of \`foliwake blocks render\`; nothing was changed`);
    if (file !== MANIFEST && (typeof digests[file] !== 'string' || !DIGEST.test(digests[file] as string))) throw new OutputRefused(`${MANIFEST} in ${outDir} has no valid sha-256 for ${file}; nothing was changed`);
  }
}

/** Runs `work` holding the lock of the output folder (claim, render, replace all inside). */
export async function withOutputLock<T>(codeRoot: string, requested: string, work: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(requested), { recursive: true });
  const release = await lockOutput(await resolveTarget(codeRoot, requested));
  try {
    return await work();
  } finally {
    await release();
  }
}

/** Test seam: runs just before the new folder is put in place (fault injection for the rollback). */
export interface ReplaceHooks {
  beforeInstall?: (fresh: string) => Promise<void>;
}

/**
 * Writes `planned` (path → text) as the whole content of `outDir`: built in a
 * fresh sibling folder, then swapped in. Call claimOutput() first, both under withOutputLock().
 */
export async function replaceOutput(codeRoot: string, requested: string, planned: ReadonlyMap<string, string>, hooks: ReplaceHooks = {}): Promise<void> {
  for (const file of planned.keys()) if (!OUTPUT_FILE.test(file)) throw new OutputRefused(`${file} is not a file that \`foliwake blocks render\` writes`);
  await mkdir(path.dirname(requested), { recursive: true });
  const outDir = await resolveTarget(codeRoot, requested);
  const parent = path.dirname(outDir);
  const tag = randomBytes(6).toString('hex');
  const fresh = path.join(parent, `.${path.basename(outDir)}.new-${tag}`);
  const old = path.join(parent, `.${path.basename(outDir)}.old-${tag}`);
  await mkdir(fresh);
  try {
    await writeFile(path.join(fresh, MARKER), MARKER_TEXT);
    for (const [file, text] of planned) {
      const absolute = path.join(fresh, ...file.split('/'));
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, text);
    }
    await claimOutput(codeRoot, requested, { recover: false }); // still the command's folder at the moment of the swap (its own fresh folder is not a leftover)
    const existed = (await kind(outDir)) !== 'missing';
    // Between the two renames the folder is briefly absent; a run stopped there is finished by recoverStranded().
    if (existed) await rename(outDir, old);
    try {
      await hooks.beforeInstall?.(fresh);
      await rename(fresh, outDir);
    } catch (error) {
      if (existed) await rename(old, outDir); // the previous output comes back
      throw error;
    }
    if (existed) await rm(old, { recursive: true, force: true });
  } catch (error) {
    await rm(fresh, { recursive: true, force: true });
    throw error;
  }
}
