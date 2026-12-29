// Whether every `asset:` reference in the working files of a project leads to something its place can use
// (docs/contracts/media-catalog.md §6.2, "Whether the working files name it rightly"), for the open CLI. The pages are
// built as `page check` builds them, by the same code and the same `LocalAssets`: what is said of a reference is what
// that build says. Only what is about a reference is kept, each with its name, and every reference that the build did
// not come to is told as not read. No draft counts, since only `foliwake dev` shows one. Nothing is written.
import path from 'node:path';

import { type AssetLink, LocalAssets } from '../catalog/index.js';
import { assetLinkOf } from '../core/content/asset-link.js';
import { workingCode } from '../core/content/working-code.js';
import type { Diagnostic } from '../content/diagnostics.js';
import { buildSite } from '../content/index.js';
import { ASSET_SCHEME, type AssetPlace, type PageAssets } from '../content/page-assets.js';
import type { Site } from '../sites/config.js';
import { closeLocalStores } from '../store/index.js';
import { projectAssetLink } from './asset-link.js';
import { loadProject } from './config-file.js';
import {
  type NamedPicture,
  type NamedPictures,
  type NamedPicturesOptions,
  type PageFolder,
  eachFolder,
  fromHere,
  nothingFound,
  readNames,
} from './named-pictures.js';
import { siteOnServer } from './site-on-server.js';

/** Where a name stands. */
type NamePlace = Pick<NamedPicture, 'name' | 'file' | 'line'>;

/** What the build says of one reference: the diagnostic of `page check`, with the name it is about. */
export interface ReferenceProblem extends Omit<Diagnostic, 'file'>, NamePlace {}

/** A former name of an item; it works, and `path` is the present one. */
export interface FormerName extends NamePlace {
  path: string;
}

/** Who said what the names mean. */
export type CatalogAnswer =
  /** `by`: the address of the server, or that it is the site's own catalog. */
  | { state: 'answered'; by: string }
  /** Nobody could be asked, so no name was looked up. */
  | { state: 'unanswered'; why: string; fix: string }
  /** The pages have no name to ask about. */
  | { state: 'not-asked' };

export interface AssetReferences {
  /** How many pages were read. */
  pages: number;
  /** How many places name an item. */
  references: number;
  catalog: CatalogAnswer;
  /** False: something here was not read, or nobody could be asked. `elsewhere` does not count. */
  complete: boolean;
  problems: ReferenceProblem[];
  former: FormerName[];
  /** What was not read, and references that were not checked; `line` null: the whole file or folder. */
  unread: NamedPictures['unread'];
  /** Sources whose pages are not files on this computer. */
  elsewhere: NamedPictures['elsewhere'];
}

type Compile = Awaited<ReturnType<typeof workingCode>>['compile'];

/** One folder of pages, built. */
interface CheckedFolder {
  problems: ReferenceProblem[];
  former: FormerName[];
  unchecked: NamePlace[];
  catalog: CatalogAnswer;
}

/** A place of a page that is being built. */
type AskedPlace = AssetPlace & Required<Pick<AssetPlace, 'at'>>;

/** The same assets, with each place they are asked about added to `asked`. */
function recording(assets: LocalAssets, asked: AskedPlace[]): PageAssets {
  return {
    prepare: (references) => assets.prepare(references),
    resolve: (place) => {
      const { at } = place;
      if (at === undefined) throw new Error(`${place.reference} was looked up without its position`);
      asked.push({ ...place, at });
      return assets.resolve(place);
    },
    describe: (asset, place) => assets.describe(asset, place),
  };
}

const nameIn = ({ reference }: AssetPlace): string => reference.slice(ASSET_SCHEME.length);

/** What is said at the place of a reference beside the codes of the catalog. */
const AT_REFERENCES = new Set(['CONTENT_IMAGE_ALT_MISSING', 'CONTENT_LINK_NESTED', 'CONTENT_LINK_UNNAMED']);

const PAGE_IMAGE = 'image';
const isPageImage = ({ at }: AskedPlace): boolean => at.line === 0;

/** Whether a diagnostic of its page is about this reference. */
function isAbout({ code, line, column, component, field }: Diagnostic, place: AskedPlace): boolean {
  if (!code.startsWith('CONTENT_ASSET_') && !AT_REFERENCES.has(code)) return false;
  if (line === place.at.line && column === place.at.column) return !(field === PAGE_IMAGE && component === null);
  return isPageImage(place) && component === null && field === PAGE_IMAGE;
}

function problemsOf(diagnostics: readonly Diagnostic[], places: readonly AskedPlace[], file: string) {
  return diagnostics.flatMap((diagnostic): ReferenceProblem[] => {
    const place = places.find((each) => isAbout(diagnostic, each));
    if (place === undefined) return [];
    return [{ ...diagnostic, name: nameIn(place), file, line: Math.max(1, diagnostic.line) }];
  });
}

/** Whether the build came to a name of the page's text at `place`: a component field stands below its fence. */
const isAt = ({ name, line }: NamePlace, place: AskedPlace): boolean =>
  nameIn(place) === name && (isPageImage(place) || place.at.line === line || isInFence(place, line));

const isInFence = ({ occ, at }: AskedPlace, fence: number): boolean => occ.startsWith('block:') && at.line > fence;

/** The names of one page that the build did not come to; both lists are in the order of the page. */
function uncheckedOf(named: readonly NamePlace[], places: readonly AskedPlace[]): NamePlace[] {
  const left = [...places];
  return named.filter((name) => {
    const at = left.findIndex((place) => isAt(name, place));
    if (at === -1) return true;
    left.splice(at, 1);
    return false;
  });
}

const byPlace = ({ at: a }: AskedPlace, { at: b }: AskedPlace): number => a.line - b.line || a.column - b.column;

function answerIn(assets: LocalAssets): CatalogAnswer {
  const answer = assets.answer();
  if (answer === null) return { state: 'not-asked' };
  if (answer.kind === 'told') return { state: 'answered', by: answer.title };
  return { state: 'unanswered', why: answer.note.message, fix: answer.note.fix };
}

function formerIn(assets: LocalAssets, named: readonly NamePlace[]): FormerName[] {
  const answer = assets.answer();
  if (answer?.kind !== 'told') return [];
  return named.flatMap(({ name, file, line }) => {
    const present = name.startsWith('~') ? null : (answer.names.get(name)?.item?.path ?? null);
    return present === null || present === name ? [] : [{ name, path: present, file, line }];
  });
}

function groupedBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(keyOf(row));
    if (group === undefined) groups.set(keyOf(row), [row]);
    else group.push(row);
  }
  return groups;
}

interface CheckedWith {
  site: Site;
  compile: Compile;
  source: () => Promise<AssetLink>;
}

async function checkFolder(
  { root, mapper }: PageFolder,
  named: readonly NamePlace[],
  { site, compile, source }: CheckedWith,
): Promise<CheckedFolder> {
  const assets = new LocalAssets({ source });
  const asked: AskedPlace[] = [];
  const build = { cwd: site.codeRoot, contentRoot: root, mapper, ...compile };
  const { pages } = await buildSite({ ...build, assets: recording(assets, asked) });
  const placesOn = groupedBy(asked.sort(byPlace), (place) => place.source);
  const namedIn = groupedBy(named, ({ file }) => file);
  const problems: ReferenceProblem[] = [];
  const unchecked: NamePlace[] = [];
  for (const { source: page, diagnostics } of pages) {
    const file = fromHere(path.join(root, page));
    const places = placesOn.get(page) ?? [];
    problems.push(...problemsOf(diagnostics, places, file));
    unchecked.push(...uncheckedOf(namedIn.get(file) ?? [], places));
  }
  return { problems, unchecked, former: formerIn(assets, named), catalog: answerIn(assets) };
}

/** The answers about several folders as one: nobody asked in one of them is nobody asked. */
function oneAnswer(answers: readonly CatalogAnswer[]): CatalogAnswer {
  const of = (state: CatalogAnswer['state']) => answers.find((answer) => answer.state === state);
  return of('unanswered') ?? of('answered') ?? { state: 'not-asked' };
}

const notChecked = ({ name, file, line }: NamePlace) => ({
  file,
  line,
  why:
    `"${ASSET_SCHEME}${name}" was not checked: it stands in a part of the page that cannot be built, or that the page ` +
    'leaves out. `foliwake page check` tells the other problems of the page.',
});

/** Checks every `asset:` reference in the working files of a site. */
export async function assetReferences(options: NamedPicturesOptions): Promise<AssetReferences> {
  const { config, site: id, content } = options;
  const site = siteOnServer(await loadProject(config), id);
  const { compile } = await workingCode(site, content === undefined ? null : path.resolve(content));
  const source = () => assetLinkOf({ assetLink: projectAssetLink }, site, true);
  const found = nothingFound();
  const checked: CheckedFolder[] = [];
  try {
    await eachFolder(site, content, found, async (folder) => {
      const before = found.named.length;
      await readNames(found, folder, compile.authoringDefault);
      checked.push(await checkFolder(folder, found.named.slice(before), { site, compile, source }));
    });
  } finally {
    closeLocalStores();
  }
  const catalog = oneAnswer(checked.map((folder) => folder.catalog));
  const unread = [...found.unread, ...checked.flatMap((folder) => folder.unchecked).map(notChecked)];
  return {
    pages: found.pages,
    references: found.named.length,
    catalog,
    complete: catalog.state !== 'unanswered' && unread.length === 0,
    problems: checked.flatMap((folder) => folder.problems),
    former: checked.flatMap((folder) => folder.former),
    unread,
    elsewhere: found.elsewhere,
  };
}
