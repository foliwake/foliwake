// `--rewrite`: the art keys of the plan's pages written as names of the catalog, in the working folder. A page is as
// planned or rewritten, and the plan knows the SHA-256 of both; anything else is refused before a byte is written. So
// a run that was stopped is run again and goes on. It never commits: a person looks at the difference first.
import { execFile } from 'node:child_process';
import { lstat, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import type { SourceConfig } from '../sources/config.js';
import { readManifests } from './manifests.js';
import { ImportError, type PageFile, type Plan, sha256Of } from './plan.js';
import { readPage, rewritten } from './rewrite-page.js';

interface Page extends PageFile {
  place: string;
  /** What is to be written; null: the page is rewritten already. */
  next: Buffer | null;
}

const refused = (why: string) => new ImportError(`${why}. Nothing was written.`);

async function pageOf({ folder, authoring }: Plan, file: PageFile): Promise<Page> {
  const place = path.join(folder, ...file.source.split('/'));
  const found = await lstat(place).catch(() => null);
  if (!found?.isFile()) throw refused(`${file.source} is not there as a file`);
  const bytes = await readFile(place);
  const now = sha256Of(bytes);
  if (now === file.rewritten) return { ...file, place, next: null };
  if (now !== file.sha256) throw refused(`${file.source} is not as it was planned`);
  const next = rewritten(readPage(bytes, authoring), authoring, file.names);
  if (sha256Of(next) !== file.rewritten) throw refused(`${file.source} would not become what was planned`);
  return { ...file, place, next };
}

const run = promisify(execFile);
const git = async (folder: string, ...words: string[]): Promise<string[]> => {
  const { stdout } = await run('git', ['-C', folder, ...words], { maxBuffer: 64 * 1024 * 1024 });
  return stdout.split('\0').filter(Boolean);
};

const unfinishedOf = (file: string) => path.join(path.dirname(file), `.${path.basename(file)}.new`);

/**
 * Refuses changes of the working copy that are not an earlier run's: a person could not tell them from these. The file
 * of the plan is none.
 */
async function requireClean(folder: string, planFile: string, pages: readonly Page[]): Promise<void> {
  const top = await run('git', ['-C', folder, 'rev-parse', '--show-toplevel']).catch(() => null);
  if (top === null) throw refused(`${folder} is in no git working copy, so nothing could be undone`);
  const root = top.stdout.trimEnd();
  const changed = await git(root, 'diff', '--name-only', '-z', 'HEAD');
  const added = await git(root, 'ls-files', '--others', '--exclude-standard', '-z');
  const own = new Set([await realpath(planFile)]);
  for (const { place, next } of pages) {
    const file = await realpath(place);
    own.add(unfinishedOf(file));
    if (next === null) own.add(file);
  }
  const others = [...changed, ...added].filter((file) => !own.has(path.join(root, file)));
  if (others.length > 0) throw refused(`The working copy has changes: ${others.slice(0, 10).join(', ')}`);
}

/** Puts the new page in the place of the planned one, whole or not at all. */
async function replace({ source, place, sha256 }: Page, next: Buffer): Promise<void> {
  const unfinished = unfinishedOf(place);
  await rm(unfinished, { force: true });
  const { mode } = await lstat(place);
  const file = await open(unfinished, 'wx', mode);
  try {
    await file.writeFile(next);
    await file.chmod(mode);
    await file.sync();
  } finally {
    await file.close();
  }
  if (sha256Of(await readFile(place)) !== sha256) {
    await rm(unfinished, { force: true });
    throw new ImportError(`${source} was changed while this ran; it and the pages after it are not rewritten.`);
  }
  await rename(unfinished, place);
}

export async function rewritePages(
  plan: Plan,
  source: SourceConfig,
  planFile: string,
  say: (line: string) => void,
): Promise<void> {
  const { digests } = await readManifests(plan.folder, source.settings, plan.library);
  if (digests.join() !== plan.manifests.join()) throw refused('The art manifests are not those of the plan');
  const pages: Page[] = [];
  for (const file of plan.pages) pages.push(await pageOf(plan, file));
  await requireClean(plan.folder, planFile, pages);
  for (const [at, page] of pages.entries()) {
    if (page.next !== null) await replace(page, page.next);
    say(`[${at + 1}/${pages.length}] ${page.next === null ? 'was rewritten' : 'rewritten'} ${page.source}`);
  }
}
