// `asset import --rewrite`: the art keys of the plan's pages written as names of the catalog, in the working folder.
//
// A page is in one of two states, and the plan knows the SHA-256 of both: as it was planned, or rewritten. Anything
// else is refused, so a run that was stopped is run again and goes on with the pages that are left. The rewritten
// pages are first built in a copy, and nothing is written unless every use of the plan then names its item. It never
// commits: the person looks at the difference first.
import { constants } from 'node:fs';
import { cp, lstat, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { unaskedAssets } from '../catalog/index.js';
import { ART_FOLDER } from '../content/art-keys.js';
import { EscapedArtKey } from '../content/art-places.js';
import type { AssetPlace, PageAssets } from '../content/page-assets.js';
import { git } from './git.js';
import { type InventoryInput, UNASKED, folderBuild } from './inventory.js';
import { readManifests, sha256Of } from './manifests.js';
import { ImportError, type Plan, requireApplicable } from './plan.js';
import { namesBySource, rewrittenPage } from './rewrite-page.js';

export interface RewriteReport {
  /** Pages written by this run. */
  rewritten: string[];
  /** Pages an earlier run had written. */
  before: string[];
  /** Whether git can show and undo the change. */
  inGit: boolean;
}

/** A page of the plan that names keys, with what it is to be. */
interface Page {
  source: string;
  place: string;
  /** As planned: null once the page is rewritten. */
  old: { sha256: string; bytes: Buffer } | null;
  bytes: Buffer;
}

/** The name a page is written under before it takes its place; one name, so that a stopped run leaves one at most. */
const unfinishedOf = (source: string) => path.posix.join(path.posix.dirname(source), `.${path.posix.basename(source)}.new`);

/** The pages of the folder must be those of the plan, each as planned or rewritten; answers the ones with keys. */
async function pagesOf(root: string, plan: Plan, authoringDefault: string | null): Promise<Page[]> {
  const names = namesBySource(plan.uses);
  const pages: Page[] = [];
  const strange: string[] = [];
  for (const { source, sha256, rewritten } of plan.files) {
    const place = path.join(root, ...source.split('/'));
    const bytes = await readFile(place).catch(() => null);
    const now = bytes === null ? null : sha256Of(bytes);
    const nameOf = names.get(source);
    if (bytes === null || (now !== sha256 && (now !== rewritten || nameOf === undefined))) strange.push(source);
    else if (nameOf !== undefined && now === sha256) {
      const next = newText(source, bytes, authoringDefault, nameOf);
      pages.push({ source, place, old: { sha256, bytes }, bytes: next });
    } else if (nameOf !== undefined) pages.push({ source, place, old: null, bytes });
  }
  if (strange.length === 0) return pages;
  throw new ImportError(`These pages are not as they were planned: ${strange.join(', ')}. Nothing was written.`);
}

function newText(source: string, bytes: Buffer, authoringDefault: string | null, nameOf: ReadonlyMap<string, string>) {
  try {
    return rewrittenPage(bytes, authoringDefault, nameOf);
  } catch (error) {
    if (!(error instanceof EscapedArtKey)) throw error;
    const fix = 'Write the key as it is, publish that, and make a new plan';
    throw new ImportError(`${source}, ${error.message}. ${fix}. Nothing was written.`);
  }
}

async function requireManifests(root: string, plan: Plan, { source, library }: InventoryInput): Promise<void> {
  const now = await readManifests(root, source.settings, library);
  const { manifest, library: planned } = plan.content;
  if (now.manifest?.sha256 === manifest?.sha256 && now.library?.sha256 === planned?.sha256) return;
  throw new ImportError('The art manifests are not those of the plan. Nothing was written.');
}

/** Refuses a page that is a link: the file that took its place would be none. */
async function requireFiles(pages: readonly Page[]): Promise<void> {
  for (const { source, place } of pages) {
    if (!(await lstat(place)).isFile()) throw new ImportError(`${source} is a link, not a file. Nothing was written.`);
  }
}

/**
 * Refuses a working copy that has changes of its own, which the person could no longer tell from these. What an
 * earlier run wrote is no such change, nor is the file of the plan. False outside a repository.
 */
async function requireClean(root: string, planFile: string, pages: readonly Page[]): Promise<boolean> {
  const top = await git(root, 'rev-parse', '--show-toplevel');
  const prefix = await git(root, 'rev-parse', '--show-prefix');
  if (top === null || prefix === null) return false;
  const tracked = await git(top, 'diff', '--name-only', '-z', 'HEAD');
  const added = await git(root, 'ls-files', '--others', '--exclude-standard', '-z');
  if (tracked === null || added === null) throw new ImportError('git cannot tell the changes. Nothing was written.');
  const inFolder = added.split('\0').filter(Boolean).map((file) => prefix + file);
  const own = new Set(pages.filter(({ old }) => old === null).map(({ source }) => prefix + source));
  for (const { source } of pages) own.add(prefix + unfinishedOf(source));
  own.add(path.relative(top, await realpath(planFile)));
  const changes = [...tracked.split('\0').filter(Boolean), ...inFolder].filter((file) => !own.has(file));
  if (changes.length === 0) return true;
  const some = changes.slice(0, 10).join(', ');
  throw new ImportError(`The working copy has changes: ${some}. Commit or undo them first. Nothing was written.`);
}

/** The folder as the engine reads it, without what it does not read; the pictures of the keys are not needed. */
async function copyOf(root: string, copy: string): Promise<void> {
  const isRead = (file: string) => {
    const name = path.basename(file);
    return file === root || (!name.startsWith('.') && file !== path.join(root, ART_FOLDER));
  };
  await cp(root, copy, { recursive: true, dereference: true, filter: isRead, mode: constants.COPYFILE_FICLONE });
}

/** What the names of the pages of a build are, each at its place. */
class NamedPlaces implements PageAssets {
  readonly #unasked = unaskedAssets(UNASKED);
  readonly #named = new Map<string, string>();
  readonly describe = this.#unasked.describe;

  resolve(place: AssetPlace) {
    this.#named.set(JSON.stringify([place.source, place.occ]), place.reference);
    return this.#unasked.resolve(place);
  }

  at(source: string, occ: string): string | undefined {
    return this.#named.get(JSON.stringify([source, occ]));
  }
}

/** Builds the rewritten pages in a copy of the folder: every use of the plan has to name its item there. */
async function requireNames(input: InventoryInput, plan: Plan, pages: readonly Page[]): Promise<void> {
  const copy = await mkdtemp(path.join(os.tmpdir(), 'foliwake-rewrite-'));
  try {
    await copyOf(input.root, copy);
    for (const { source, bytes } of pages) await writeFile(path.join(copy, ...source.split('/')), bytes);
    const named = new NamedPlaces();
    const { built, seen } = await folderBuild({ ...input, root: copy }, named);
    const planned = new Set(plan.files.map(({ source }) => source));
    const added = built.pages.map(({ source }) => source).filter((source) => !planned.has(source));
    if (added.length > 0) throw new ImportError(`The plan has no such page: ${added.join(', ')}. Nothing was written.`);
    const wrong = plan.uses.filter(({ source, occ, to }) => named.at(source, occ) !== `asset:${to}`);
    const left = [...seen.named.keys()];
    if (wrong.length === 0 && left.length === 0) return;
    const where = [...new Set([...wrong.map(({ source, occ }) => `${source} (${occ})`), ...left])].join(', ');
    throw new ImportError(`These places would not name the plan's item: ${where}. Nothing was written.`);
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

/** Puts the new page in the place of the planned one, whole or not at all. */
async function replace(root: string, { source, place, old, bytes }: Page): Promise<void> {
  const unfinished = path.join(root, ...unfinishedOf(source).split('/'));
  await rm(unfinished, { force: true });
  const { mode } = await lstat(place);
  const file = await open(unfinished, 'wx', mode);
  try {
    await file.writeFile(bytes);
    await file.chmod(mode);
    await file.sync();
  } finally {
    await file.close();
  }
  if (sha256Of(await readFile(place)) !== old!.sha256) {
    await rm(unfinished, { force: true });
    throw new ImportError(`${source} was changed while this ran; it and the pages after it are not rewritten.`);
  }
  await rename(unfinished, place);
}

export interface RewriteOptions {
  /** The file of the plan (absolute): it may lie in the working copy. */
  planFile: string;
  onPage?(source: string, done: number, of: number): void;
}

export async function rewritePages(
  input: InventoryInput,
  plan: Plan,
  { planFile, onPage }: RewriteOptions,
): Promise<RewriteReport> {
  requireApplicable(plan);
  await requireManifests(input.root, plan, input);
  const pages = await pagesOf(input.root, plan, plan.content.authoring);
  await requireFiles(pages);
  const inGit = await requireClean(input.root, planFile, pages);
  await requireNames(input, plan, pages);
  const left = pages.filter(({ old }) => old !== null);
  const before = pages.filter(({ old }) => old === null).map(({ source }) => source);
  for (const [at, page] of left.entries()) {
    await replace(input.root, page);
    onPage?.(page.source, at + 1, left.length);
  }
  return { rewritten: left.map(({ source }) => source), before, inGit };
}
