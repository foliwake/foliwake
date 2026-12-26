// The files of the drafts folder (docs/contracts/media-catalog.md §6.3), by the names they claim. `signs/left-arm.png`
// is a draft of `asset:signs/left-arm`. A file claims a name also when it cannot be its draft: with another spelling
// (`Signs/Left arm.png`), in a format no page shows, or behind a link. Such a claim is an error where a page uses the
// name, never the picture of the catalog in its place. Only names are read here, no file.
import { type BigIntStats, type Dirent, readdirSync } from 'node:fs';
import path from 'node:path';

import { BRAND } from '@foliwake/release-formats/brand';

import { imageKind } from '../../files/image.js';
import { extensionsOf } from '../../files/kinds.js';
import { isPath } from '../rules/values.js';
import { DraftUnreachable, reach, standsAt, stateOf } from './draft-path.js';

/** The one place of the drafts of a project, below its code root. */
export const DRAFTS_FOLDER = `${BRAND.stateDirName}/drafts`;

/** What has the name of a picture in the folder. */
export interface DraftFile {
  /** Below the code root: `.foliwake/drafts/signs/left-arm.png`. */
  file: string;
  /** The name it claims, in the letters of an item path. */
  claims: string;
  /** Whether it is named exactly as the name it claims. */
  isExact: boolean;
  /** Anything but a regular file, a link too, is an error for its name. */
  kind: 'file' | 'link' | 'other';
  /** Another text once it changed (draft-path.ts). */
  state: string;
  changedMs: number;
}

/** A place that cannot be looked into: it claims every name below it. */
export interface ClosedFolder {
  /** Below the code root. */
  file: string;
  /** The names below it start with this. */
  claims: string;
  isExact: boolean;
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

/** The name something in the folder stands for: its own when that is an item path, else what it may have meant. */
function claimOf(name: string): Pick<DraftFile, 'claims' | 'isExact'> {
  const isExact = isPath(name);
  return { claims: isExact ? name : folded(name), isExact };
}

const kindOf = (info: BigIntStats): DraftFile['kind'] => {
  if (info.isSymbolicLink()) return 'link';
  return info.isFile() ? 'file' : 'other';
};

const below = (file: string): string => file.slice(DRAFTS_FOLDER.length + 1);

function closedAt(file: string, why: ClosedFolder['why']): ClosedFolder {
  if (below(file) === '') return { file, claims: '', isExact: true, why };
  const { claims, isExact } = claimOf(below(file));
  return { file, claims: `${claims}/`, isExact, why };
}

/** The entries of a folder below the code root; null when it is gone. */
function entriesOf(codeRoot: string, folder: string): Dirent[] | null {
  if (!reach(codeRoot, folder).isDirectory()) return null;
  return readdirSync(path.join(codeRoot, folder), { withFileTypes: true });
}

function addFile(codeRoot: string, file: string, list: DraftList): void {
  const info = standsAt(path.join(codeRoot, file));
  if (info === null) return;
  const claim = claimOf(stemOf(below(file)));
  list.files.push({ file, ...claim, kind: kindOf(info), state: stateOf(info), changedMs: Number(info.ctimeMs) });
}

function walkEntries(codeRoot: string, folder: string, list: DraftList): void {
  const entries = entriesOf(codeRoot, folder) ?? [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name.startsWith('.')) continue;
    const file = `${folder}/${entry.name}`;
    if (entry.isDirectory()) walk(codeRoot, file, list);
    else if (isPicture(file)) addFile(codeRoot, file, list);
    else if (entry.isSymbolicLink()) list.closed.push(closedAt(file, 'link'));
  }
}

function walk(codeRoot: string, folder: string, list: DraftList): void {
  try {
    walkEntries(codeRoot, folder, list);
  } catch (error) {
    const why = error instanceof DraftUnreachable ? error.why : null;
    if (why !== 'gone') list.closed.push(closedAt(folder, why === 'link' ? 'link' : 'unread'));
  }
}

/** What the drafts folder of a project holds now; nothing without one, also behind a linked state folder. */
export function listDrafts(codeRoot: string): DraftList {
  const list: DraftList = { files: [], closed: [] };
  if (standsAt(path.join(codeRoot, DRAFTS_FOLDER)) !== null) walk(codeRoot, DRAFTS_FOLDER, list);
  return list;
}

/** What claims one name, in the order of the files' names. */
export interface DraftClaim {
  files: DraftFile[];
  closed: ClosedFolder | null;
}

/** The claims on one name: what is named exactly so, else what may have been meant. */
function claimOn(name: string, { files, closed }: DraftList): DraftClaim | null {
  for (const isExact of [true, false]) {
    const same = files.filter((file) => file.isExact === isExact && file.claims === name);
    const above = closed.find((folder) => folder.isExact === isExact && name.startsWith(folder.claims)) ?? null;
    if (same.length > 0 || above !== null) return { files: same, closed: above };
  }
  return null;
}

/** The claims on `names`; a name nobody claims is left out. */
export function claimsOn(names: readonly string[], list: DraftList): Map<string, DraftClaim> {
  const claims = names.map((name) => [name, claimOn(name, list)] as const);
  return new Map(claims.filter((each): each is [string, DraftClaim] => each[1] !== null));
}

/** The folder as a build will find it. */
export interface ObservedDrafts {
  /** Each file and closed folder, by its path below the code root, with a text that is another one once it changed. */
  files: ReadonlyMap<string, string>;
  newestChangeMs: number;
}

/** Looks at the folder as the reader does, for a watcher and for a kept site; reads no file. */
export function observeDrafts(codeRoot: string): ObservedDrafts {
  const { files, closed } = listDrafts(codeRoot);
  const seen = new Map(closed.map(({ file, why }): [string, string] => [file, why]));
  for (const { file, kind, state } of files) seen.set(file, `${kind} ${state}`);
  return { files: seen, newestChangeMs: Math.max(0, ...files.map(({ changedMs }) => changedMs)) };
}
