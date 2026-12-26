// The files of the drafts folder (docs/contracts/media-catalog.md §6.3), by the names they claim. `signs/left-arm.png`
// is a draft of `asset:signs/left-arm`. A file claims a name also when it cannot be its draft: with another spelling
// (`Signs/Left arm.png`), in a format no page shows, or behind a link. Such a claim is an error where a page uses the
// name, never the picture of the catalog in its place. Only names are read here, no file.
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import { BRAND } from '@foliwake/release-formats/brand';

import { imageKind } from '../../files/image.js';
import { extensionsOf } from '../../files/kinds.js';
import { isPath } from '../rules/values.js';

/** The one place of the drafts of a project, below its code root. */
export const DRAFTS_FOLDER = `${BRAND.stateDirName}/drafts`;

/** A picture file of the folder. */
export interface DraftFile {
  /** Below the drafts folder, `/`-separated. */
  file: string;
  /** The name it claims, in the letters of an item path. */
  claims: string;
  isLink: boolean;
}

/** A place that cannot be looked into: it claims every name below it. */
export interface ClosedFolder {
  file: string;
  /** The names below it start with this. */
  claims: string;
  why: 'link' | 'unread';
}

export interface DraftList {
  files: DraftFile[];
  closed: ClosedFolder[];
}

const TAKEN: ReadonlySet<string> = new Set(extensionsOf(imageKind));
/** Pictures too, for a person; no page shows them. A file of any other extension is no draft (a note, a source file). */
const NOT_TAKEN: ReadonlySet<string> = new Set(['.svg', '.heic', '.heif', '.tif', '.tiff', '.bmp', '.ico', '.jxl']);

export const extensionOfDraft = (file: string): string => path.posix.extname(file).toLowerCase();
export const isTakenFormat = (file: string): boolean => TAKEN.has(extensionOfDraft(file));

const isPicture = (file: string): boolean => isTakenFormat(file) || NOT_TAKEN.has(extensionOfDraft(file));

const stemOf = (file: string): string => file.slice(0, file.length - path.posix.extname(file).length);

const ACCENTS = /\p{M}/gu;

/** One folder or file name in the letters of an item path, as `foliwake asset push` folds it. */
function foldedSegment(segment: string): string {
  const plain = segment.normalize('NFKD').replace(ACCENTS, '').toLowerCase();
  return plain
    .replace(/[^a-z0-9_]+/g, '-')
    .replace(/^[-_]+/, '')
    .replace(/-+$/, '');
}

const folded = (name: string): string => name.split('/').map(foldedSegment).join('/');

/** Whether a file is named exactly as the name it claims. */
export const isNamedExactly = ({ file, claims }: DraftFile): boolean => stemOf(file) === claims && isPath(claims);

async function walk(folder: string, below: string, list: DraftList): Promise<void> {
  const claims = below === '' ? '' : `${folded(below)}/`;
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') list.closed.push({ file: below, claims, why: 'unread' });
    return [];
  });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name.startsWith('.')) continue;
    const file = below === '' ? entry.name : `${below}/${entry.name}`;
    const isLink = entry.isSymbolicLink();
    if (entry.isDirectory()) await walk(path.join(folder, entry.name), file, list);
    else if (isPicture(file) && (entry.isFile() || isLink))
      list.files.push({ file, claims: folded(stemOf(file)), isLink });
    else if (isLink) list.closed.push({ file, claims: `${folded(file)}/`, why: 'link' });
  }
}

/** What the drafts folder of a project holds now; nothing without one. */
export async function listDrafts(codeRoot: string): Promise<DraftList> {
  const list: DraftList = { files: [], closed: [] };
  const root = path.join(codeRoot, DRAFTS_FOLDER);
  const info = await lstat(root).catch(() => null);
  if (info?.isSymbolicLink()) list.closed.push({ file: '', claims: '', why: 'link' });
  if (info?.isDirectory()) await walk(root, '', list);
  return list;
}

/** What claims one name, in the order of the files' names. */
export interface DraftClaim {
  files: DraftFile[];
  closed: ClosedFolder | null;
}

/** The claims on `names`; a name nobody claims is left out. */
export function claimsOn(names: readonly string[], { files, closed }: DraftList): Map<string, DraftClaim> {
  const byName = new Map<string, DraftFile[]>();
  for (const file of files) byName.set(file.claims, [...(byName.get(file.claims) ?? []), file]);
  const claims = names.map((name): [string, DraftClaim] => {
    const above = closed.find((folder) => name.startsWith(folder.claims)) ?? null;
    return [name, { files: byName.get(name) ?? [], closed: above }];
  });
  return new Map(claims.filter(([, claim]) => claim.files.length > 0 || claim.closed !== null));
}

/** The files of the folder, each with a text that is another one once it changed. */
export type ObservedDrafts = Map<string, string>;

/** The pictures of the folder as they are now, by their path below the code root, for a watcher. */
export async function observeDrafts(codeRoot: string): Promise<ObservedDrafts> {
  const { files, closed } = await listDrafts(codeRoot);
  const observed: ObservedDrafts = new Map(closed.map(({ file, why }) => [path.posix.join(DRAFTS_FOLDER, file), why]));
  for (const { file } of files) {
    const at = path.posix.join(DRAFTS_FOLDER, file);
    const info = await lstat(path.join(codeRoot, at)).catch(() => null);
    if (info !== null) observed.set(at, `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
  }
  return observed;
}
