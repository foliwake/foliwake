// Whether every `asset:` reference in the working files of a project leads to something its place can use
// (docs/contracts/media-catalog.md §6.2, "Whether the working files name it rightly"), for the open CLI. The pages are
// built as `page check` builds them, by the same code and the same `LocalAssets`: what is said of a reference is what
// that build says. No draft counts, since only `foliwake dev` shows one. Nothing is written.
//
// One rule keeps silence from meaning "all is well". The folder is read once. Every name in that reading is either
// checked to the end by the build (PageAssets `checked`) or told as not read, and so is whatever else the build refused:
// it went no further there, and may have missed a name. No text is searched for names here.
import path from 'node:path';

import type { SourcePosition } from '@foliwake/release-formats/yaml';

import { type AssetLink, type ItemsOf, LocalAssets } from '../catalog/index.js';
import { assetLinkOf } from '../core/content/asset-link.js';
import { workingCode } from '../core/content/working-code.js';
import type { Diagnostic } from '../content/diagnostics.js';
import { type SiteResult, buildSite } from '../content/index.js';
import type { AssetPlace, PageAssets } from '../content/page-assets.js';
import { READ_FIXES } from '../content/page-source.js';
import type { PageResult } from '../content/page.js';
import type { Site } from '../sites/config.js';
import { closeLocalStores } from '../store/index.js';
import { connectionOf, projectAssetLink } from './asset-link.js';
import { loadProject } from './config-file.js';
import {
  type NamedPicture,
  type NamedPictures,
  type NamedPicturesOptions,
  type NamingPage,
  type PageFolder,
  addNames,
  eachFolder,
  fromHere,
  nothingFound,
  readPages,
} from './named-pictures.js';
import { siteOnServer } from './site-on-server.js';

export interface AssetReferencesOptions extends NamedPicturesOptions {
  /** The address of the server that has `site`; absent: the server is not compared. */
  server?: string | undefined;
}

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
  /** The working files here are of another site than the one asked about, so nobody was asked. */
  | { state: 'other-site'; site: string; by: string }
  /** The pages have no name to ask about. */
  | { state: 'not-asked' };

type Unread = NamedPictures['unread'];

export interface AssetReferences {
  /** How many pages were read. */
  pages: number;
  /** How many places name an item. */
  references: number;
  catalog: CatalogAnswer;
  /** False: something here was not read or not checked, or nobody was asked. `elsewhere` does not count. */
  complete: boolean;
  problems: ReferenceProblem[];
  former: FormerName[];
  /** What was not read, and references that were not checked to the end; `line` null: the whole file or folder. */
  unread: Unread;
  /** Sources whose pages are not files on this computer. */
  elsewhere: NamedPictures['elsewhere'];
}

/** One folder of pages, built. */
type CheckedFolder = Pick<AssetReferences, 'references' | 'problems' | 'former' | 'unread' | 'catalog'>;

/** A place of a page that is being built. */
type AskedPlace = AssetPlace & Required<Pick<AssetPlace, 'at'>>;

/** What a build did with the references of its pages. */
interface Checks {
  /** Every place that was looked up, by page. */
  asked: Map<string, AskedPlace[]>;
  /** The occurrences that were checked to the end, by page. */
  done: Map<string, Set<string>>;
}

function entryOf<T>(entries: Map<string, T>, key: string, empty: () => T): T {
  const entry = entries.get(key) ?? empty();
  entries.set(key, entry);
  return entry;
}

/** The same assets, with what becomes of each place kept in `checks`. */
function recording(assets: LocalAssets, { asked, done }: Checks): PageAssets {
  return {
    prepare: (references) => assets.prepare(references),
    resolve: (place) => {
      const { at, source } = place;
      if (at === undefined) throw new Error(`${place.reference} was looked up without its position`);
      entryOf(asked, source, () => []).push({ ...place, at });
      return assets.resolve(place);
    },
    describe: (asset, place) => assets.describe(asset, place),
    checked: ({ source, occ }) => void entryOf(done, source, () => new Set()).add(occ),
  };
}

/** What is written after the scheme, whose letters may be wrong. */
const nameIn = (reference: string): string => reference.slice(reference.indexOf(':') + 1).trim();

/** What is said at the place of a reference beside the codes of the catalog. */
const AT_REFERENCES = new Set(['CONTENT_IMAGE_ALT_MISSING', 'CONTENT_LINK_NESTED', 'CONTENT_LINK_UNNAMED']);

const isOfCatalog = ({ code }: Diagnostic): boolean => code.startsWith('CONTENT_ASSET_');

const PAGE_IMAGE = 'image';

/** Whether a diagnostic of a page stands at this place. The page image is looked up at line 0 and told of at line 1. */
function isAt({ line, column, component, field }: Diagnostic, at: SourcePosition): boolean {
  const isPageImage = component === null && field === PAGE_IMAGE;
  if (line === at.line && column === at.column) return !isPageImage || line === 0;
  return isPageImage && at.line === 0;
}

/** The reference of a page that a diagnostic is about: one that was looked up, or that was refused as it stands. */
function referenceOf(diagnostic: Diagnostic, asked: readonly AskedPlace[], { refusedAssets = [] }: PageResult) {
  const isAboutNames = isOfCatalog(diagnostic) || AT_REFERENCES.has(diagnostic.code);
  const place = isAboutNames ? asked.find(({ at }) => isAt(diagnostic, at)) : undefined;
  const refused = diagnostic.severity === 'error' ? refusedAssets.find((at) => isAt(diagnostic, at)) : undefined;
  return place?.reference ?? refused?.reference ?? null;
}

/** A warning that a component is shown as code: nothing in it was looked at. */
const SHOWN_AS_CODE = 'COMPONENT_FENCE_CASE';

/** Whether what a diagnostic is about may hold a name nobody looked at: the validator went no further there. */
const hidesNames = (diagnostic: Diagnostic): boolean =>
  diagnostic.severity === 'error' || isOfCatalog(diagnostic) || diagnostic.code === SHOWN_AS_CODE;

/**
 * What the build said, each thing once: the problems of references with their names, and as not read every other error
 * of a page or of the folder.
 */
function sortedOut({ pages, diagnostics }: SiteResult, { asked }: Checks, { root }: PageFolder, codeRoot: string) {
  const problems: ReferenceProblem[] = [];
  const unread: Unread = [];
  const ofPages = new Set<Diagnostic>();
  const addUnread = (file: string, { code, line, message }: Diagnostic) =>
    unread.push({ file, line: Object.hasOwn(READ_FIXES, code) ? null : Math.max(1, line), why: message });
  for (const page of pages) {
    const file = fromHere(path.join(root, page.source));
    for (const diagnostic of page.diagnostics) {
      ofPages.add(diagnostic);
      const reference = referenceOf(diagnostic, asked.get(page.source) ?? [], page);
      const line = Math.max(1, diagnostic.line);
      if (reference !== null) problems.push({ ...diagnostic, name: nameIn(reference), file, line });
      else if (hidesNames(diagnostic)) addUnread(file, diagnostic);
    }
  }
  const ofFolder = diagnostics.filter((diagnostic) => !ofPages.has(diagnostic));
  for (const diagnostic of ofFolder) addUnread(fromHere(path.resolve(codeRoot, diagnostic.file)), diagnostic);
  return { problems, unread };
}

const NOT_ASKED = 'nobody could be asked what it means.';
const NOT_REACHED =
  'it stands in a part of the page that cannot be built, or the page has another error, and then it is not known ' +
  'whether a link is on it. `foliwake page check` tells the other errors.';

/** The names that the build did not check to the end. */
function uncheckedIn(naming: readonly NamingPage[], { done }: Checks, why: string): Unread {
  return naming.flatMap(({ source, file, named }) => {
    const left = named.filter(({ occ }) => !done.get(source)?.has(occ));
    return left.map(({ reference, line }) => ({ file, line, why: `"${reference}" was not checked: ${why}` }));
  });
}

function answerIn(assets: LocalAssets): CatalogAnswer {
  const answer = assets.answer();
  if (answer === null) return { state: 'not-asked' };
  if (answer.kind === 'told') return { state: 'answered', by: answer.title };
  return { state: 'unanswered', why: answer.note.message, fix: answer.note.fix };
}

function formerIn(assets: LocalAssets, naming: readonly NamingPage[]): FormerName[] {
  const answer = assets.answer();
  if (answer?.kind !== 'told') return [];
  const placesOf = ({ file, named }: NamingPage) =>
    named.map(({ reference, line }) => ({ name: nameIn(reference), file, line }));
  return naming.flatMap(placesOf).flatMap((place) => {
    const present = place.name.startsWith('~') ? null : (answer.names.get(place.name)?.item?.path ?? null);
    return present === null || present === place.name ? [] : [{ ...place, path: present }];
  });
}

interface CheckedWith {
  site: Site;
  compile: Awaited<ReturnType<typeof workingCode>>['compile'];
  source: () => Promise<AssetLink>;
}

/** Reads one folder, adds what is in it to `found`, and builds its pages from that reading. */
async function checkFolder(
  found: NamedPictures,
  folder: PageFolder,
  { site, compile, source }: CheckedWith,
): Promise<CheckedFolder> {
  const reading = await readPages(folder);
  const text = nothingFound(); // what is not read is told by the build, the one source of it
  const naming = addNames(text, folder, reading, compile.authoringDefault);
  found.pages += text.pages;
  const assets = new LocalAssets({ source });
  const checks: Checks = { asked: new Map(), done: new Map() };
  const { root, mapper } = folder;
  const build = { cwd: site.codeRoot, contentRoot: root, mapper, reading, ...compile };
  const built = await buildSite({ ...build, assets: recording(assets, checks) });
  const { problems, unread } = sortedOut(built, checks, folder, site.codeRoot);
  const catalog = answerIn(assets);
  const why = catalog.state === 'unanswered' ? NOT_ASKED : NOT_REACHED;
  unread.push(...uncheckedIn(naming, checks, why));
  const refused = built.pages.flatMap(({ refusedAssets = [] }) => refusedAssets);
  return {
    references: text.named.length + refused.length,
    problems,
    former: formerIn(assets, naming),
    unread,
    catalog,
  };
}

/** The answers about several folders as one: nobody asked in one of them is nobody asked. */
function oneAnswer(answers: readonly CatalogAnswer[]): CatalogAnswer {
  const of = (state: CatalogAnswer['state']) => answers.find((answer) => answer.state === state);
  return of('unanswered') ?? of('answered') ?? { state: 'not-asked' };
}

/** What the command asks about; null: it did not say. */
interface Asked {
  site: string | null;
  origin: string | null;
}

async function askedBy({ site, server }: AssetReferencesOptions): Promise<Asked> {
  if (server === undefined) return { site: site ?? null, origin: null };
  const { serverOrigin } = await import('@foliwake/cli');
  return { site: site ?? null, origin: serverOrigin(server) };
}

/** Whose items the folder means. A catalog that is read here is on the server its folder is linked to as this site. */
async function meantBy(link: AssetLink, { codeRoot }: Site): Promise<ItemsOf | null> {
  const of = link.kind === 'server' ? link.server.of : (link.of ?? null);
  if (of === null || of.origin !== null) return of;
  const connection = await connectionOf(codeRoot);
  return { ...of, origin: connection?.site === of.site ? connection.origin : null };
}

const isMeant = ({ site, origin }: Asked, of: ItemsOf): boolean =>
  (site === null || site === of.site) && (origin === null || origin === of.origin);

const otherSite = ({ site, origin }: ItemsOf): CatalogAnswer => ({
  state: 'other-site',
  site,
  by: origin ?? 'the media catalog of this site',
});

/** An answer that is given whatever the pages name: the folder is of another site, or does not say of which. */
async function refusalOf(link: AssetLink, site: Site, asked: Asked): Promise<CatalogAnswer | null> {
  if (asked.site === null && asked.origin === null) return null;
  const of = await meantBy(link, site);
  if (of !== null) return isMeant(asked, of) ? null : otherSite(of);
  return link.kind === 'unasked' ? { state: 'unanswered', why: link.why, fix: link.fix } : null;
}

const REFUSED: AssetLink = {
  kind: 'unasked',
  why: 'The working files here are not known to be of the site that is asked about.',
  fix: 'Run the command in the folder of that site, or name the site of this folder.',
};

/** Who is asked about the names. Whose items they are is looked at before anything else, and before each question. */
async function sourceOf(site: Site, options: AssetReferencesOptions) {
  const asked = await askedBy(options);
  let refused: CatalogAnswer | null = null;
  const source = async (): Promise<AssetLink> => {
    const link = await assetLinkOf({ assetLink: projectAssetLink }, site, true);
    const refusal = await refusalOf(link, site, asked);
    refused ??= refusal;
    return refusal === null ? link : REFUSED;
  };
  await source();
  return { source, refused: () => refused };
}

/** Checks every `asset:` reference in the working files of a site. */
export async function assetReferences(options: AssetReferencesOptions): Promise<AssetReferences> {
  const { config, site: id, content } = options;
  const site = siteOnServer(await loadProject(config), id);
  const { compile } = await workingCode(site, content === undefined ? null : path.resolve(content));
  const found = nothingFound();
  const checked: CheckedFolder[] = [];
  try {
    const { source, refused } = await sourceOf(site, options);
    await eachFolder(site, content, found, async (folder) => {
      checked.push(await checkFolder(found, folder, { site, compile, source }));
    });
    const catalog = refused() ?? oneAnswer(checked.map((folder) => folder.catalog));
    const unread = [...found.unread, ...checked.flatMap((folder) => folder.unread)];
    return {
      pages: found.pages,
      references: checked.reduce((sum, folder) => sum + folder.references, 0),
      catalog,
      complete: (catalog.state === 'answered' || catalog.state === 'not-asked') && unread.length === 0,
      problems: checked.flatMap((folder) => folder.problems),
      former: checked.flatMap((folder) => folder.former),
      unread,
      elsewhere: found.elsewhere,
    };
  } finally {
    closeLocalStores();
  }
}
