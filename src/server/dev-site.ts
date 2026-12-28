// The working site of `foliwake dev`: the pages compiled against the site code of the working directory. With
// `keep` (`--watch`) a build is kept until one of the files it read changes, and requests that come together share
// one (kept-build.ts); without it every call reads and builds everything.
import path from 'node:path';

import { BRAND, stateDir } from '@foliwake/release-formats/brand';

import {
  type AssetSource,
  type DraftsFolder,
  LocalAssets,
  type LocalFile,
  type LocalPicture,
  type LocalPictures,
  draftsFolderOf,
  localDrafts,
  observeDrafts,
} from '../catalog/index.js';
import { writeBlockTypes } from '../blocks/types.js';
import { withEntities } from '../collections/local-entities.js';
import { type BuildSiteOptions, type SiteResult, buildSite, formatDiagnostic } from '../content/index.js';
import { localReferences } from '../content/reference-resolve.js';
import { type SiteCode, readSiteCode } from '../content/site-code.js';
import { CODE_ROOTS, CODE_ROOT_FILES } from '../publish/git.js';
import type { DevServerOptions } from './dev-options.js';
import type { PictureName, PictureOf } from './dev-assets.js';
import { createDraftReporter } from './dev-drafts.js';
import type { LinkedFileOf, LinkedName } from './dev-linked.js';
import { devSiteIssues } from './dev-site-issues.js';
import { type ObservedInputs, createKeptBuild } from './kept-build.js';
import { type ObservedTree, SETTLED_AFTER_MS, observeFiles } from './observed-files.js';

const TAG = `[${BRAND.command}]`;

/** The pages and the site code they were compiled against. */
export interface BuiltSite {
  site: SiteResult;
  code: SiteCode;
  /** What this build was told about the media catalog, with the pictures its pages show; null: nobody was asked. */
  assets: LocalAssets | null;
}

export interface DevSite {
  /** The site as the working files are now. */
  current(): Promise<BuiltSite>;
  /** The site code as the working files are now, without building pages. */
  currentCode(): Promise<SiteCode>;
  /** The site code read last; null before the first read. */
  lastCode(): SiteCode | null;
  /** The media catalog picture of this original, when a page of the present site shows it; else null. */
  pictureOf: PictureOf;
  /** The same for a file of the media catalog that a page links. */
  fileOf: LinkedFileOf;
  /** Whether a page of the present site links this data file of the content folder (its path there), or a companion. */
  linksLocal: (source: string) => boolean;
}

export interface DevSiteOptions extends Pick<DevServerOptions, 'mapper' | 'sourceRoots' | 'data' | 'collections'> {
  cwd: string;
  contentRoot: string;
  media: BuildSiteOptions['media'];
  /** Who answers about the media catalog; null: a page that names an item is an error. */
  assetSource: AssetSource | null;
  pictures: LocalPictures;
  /** Where the drafts of pictures are; absent: the usual place below `cwd`. */
  drafts?: DraftsFolder | undefined;
  log: (text: string) => void;
  keep: boolean;
}

/** The same with the drafts of pictures, looked at as their reader does (catalog/local/draft-files.ts). */
function withDraftFiles({ key, settled }: ObservedInputs, folder: DraftsFolder): ObservedInputs {
  const startedAt = Date.now();
  const { files, newestChangeMs } = observeDrafts(folder);
  const drafts = JSON.stringify([...files]);
  return { key: `${key} ${drafts}`, settled: settled && newestChangeMs < startedAt - SETTLED_AFTER_MS };
}

/** What a build reads, observed without reading it. */
function inputsOf({ cwd, contentRoot, collections }: DevSiteOptions, draftsFolder: DraftsFolder) {
  const codeTrees = CODE_ROOTS.map((root): ObservedTree => ({ root: path.join(cwd, root), followLinks: true }));
  const codeFiles = CODE_ROOT_FILES.map((file) => path.join(cwd, file));
  // Pages and what they link are read inside the content root only, and links to folders are not listed for pages.
  const content: ObservedTree = { root: contentRoot, followLinks: false };
  // The state folder is written by the build itself (image variants, block types), but for the drafts of pictures.
  const ignored = {
    ignoredNames: new Set(['.git', '.DS_Store', BRAND.stateDirName]),
    ignoredPaths: new Set([stateDir(cwd)]),
  };
  return {
    code: (): ObservedInputs => observeFiles({ trees: codeTrees, files: codeFiles, ...ignored }),
    async site(): Promise<ObservedInputs> {
      const tables = (await collections?.inputs()) ?? [];
      const seen = observeFiles({ trees: [...codeTrees, content], files: [...codeFiles, ...tables], ...ignored });
      return withDraftFiles(seen, draftsFolder);
    },
  };
}

/** Logs the terminal form of a build's problems whenever the set of them changes. */
function createReporter(log: (text: string) => void): (site: SiteResult, otherLines: readonly string[]) => void {
  let lastReport: string | null = null;
  return (site, otherLines) => {
    const report = [...site.diagnostics.map(formatDiagnostic), ...otherLines].join('\n');
    if (report === lastReport) return;
    lastReport = report;
    log(report ? `${TAG} diagnostics:\n${report}` : `${TAG} content OK, no diagnostics`);
  };
}

/**
 * Writes the types of the blocks for editors (.foliwake/types/, blocks/types.ts) with every build. A failure (a
 * linked folder, a read-only checkout) is shown and the server goes on: pages do not need them.
 */
function createTypesWriter(cwd: string, log: (text: string) => void): (code: SiteCode) => Promise<void> {
  let lastProblem: string | null = null;
  return async (code) => {
    const problem = await writeBlockTypes(cwd, code.pack).then(
      () => null,
      (error: Error) => error.message,
    );
    if (problem !== null && problem !== lastProblem) log(`${TAG} block types for editors not written: ${problem}`);
    lastProblem = problem;
  };
}

const keyOf = ({ draft, sha256, ext }: PictureName): string => `${draft ?? ''} ${sha256}.${ext}`;
const keyOfFile = ({ sha256, ext }: LinkedName): string => `${sha256}.${ext}`;

/** What the pages of one build have of the media catalog, by what an address says. */
interface CatalogFiles {
  assets: LocalAssets;
  pictures: ReadonlyMap<string, LocalPicture>;
  linked: ReadonlyMap<string, LocalFile>;
  /** The data files of the content folder that the pages link, and their companions, by their paths there. */
  local: ReadonlySet<string>;
}

/** The data files that finished pages link, each with its companions beside it. */
function localDataOf(pages: SiteResult['pages']): Set<string> {
  const files = pages.filter(({ body }) => body !== null).flatMap(({ data }) => Object.entries(data ?? {}));
  const withCompanions = files.flatMap(([source, { companions }]) => [
    source,
    ...companions.map(({ name }) => path.posix.join(path.posix.dirname(source), name)),
  ]);
  return new Set(withCompanions);
}

function catalogFilesOf({ assets, site: { pages } }: BuiltSite): CatalogFiles | null {
  if (assets === null) return null;
  const pictures = assets.shownBy(pages).map((each) => [keyOf({ ...each, ...each.version }), each] as const);
  const linked = assets.linkedBy(pages).map((each) => [keyOfFile(each.version), each] as const);
  return { assets, pictures: new Map(pictures), linked: new Map(linked), local: localDataOf(pages) };
}

/**
 * The build, with the files of the media catalog that may be sent: those of the site built last, exchanged with it.
 * A build that failed has none. `current`: the site as a page load has it.
 */
function withCatalogFiles(compile: (assets?: LocalAssets) => Promise<BuiltSite>, current: () => Promise<BuiltSite>) {
  let shown: CatalogFiles | null = null;
  let begun = 0;
  let ended = 0;
  let renewal: Promise<unknown> | null = null;

  /** The outcome of build number `turn`; one that began before the last shown one changes nothing. */
  function show(turn: number, built: BuiltSite | null): void {
    if (turn < ended) return;
    ended = turn;
    shown = built && catalogFilesOf(built);
  }

  async function build(assets?: LocalAssets): Promise<BuiltSite> {
    const turn = ++begun;
    try {
      const built = await compile(assets);
      show(turn, built);
      return built;
    } catch (error) {
      show(turn, null);
      throw error;
    }
  }

  /** The site for the same files with an answer of now: itself when its pages would be the same. */
  async function again(site: BuiltSite): Promise<BuiltSite> {
    const assets = (await site.assets?.again()) ?? null;
    return assets === null || assets === site.assets ? site : build(assets);
  }

  /** A file of an old answer is asked for: the site is renewed once, as for a page. */
  function renew(): Promise<unknown> {
    renewal ??= current()
      .catch(() => undefined)
      .finally(() => (renewal = null));
    return renewal;
  }

  /** The file as the site shown now has it, and what its answer is worth; null: no page of it has one. */
  async function shownAs<T>(pick: (site: CatalogFiles) => T | undefined) {
    for (;;) {
      const now = shown;
      const file = now === null ? undefined : pick(now);
      if (now === null || file === undefined) return null;
      const standing = await now.assets.standing();
      if (now === shown) return { file, standing }; // else another site came meanwhile
    }
  }

  /** The file when the server, the site and the sign-in still stand for it now; asked before every use of a cache. */
  async function allowed<T>(pick: (site: CatalogFiles) => T | undefined): Promise<T | null> {
    if ((await shownAs(pick))?.standing === 'old') await renew();
    const found = await shownAs(pick);
    return found?.standing === 'present' ? found.file : null;
  }

  async function pictureOf(name: PictureName): Promise<LocalPicture | null> {
    const key = keyOf(name);
    // No server is asked whether the author may see their own file.
    if (name.draft !== null) return shown?.pictures.get(key) ?? null;
    return allowed(({ pictures }) => pictures.get(key));
  }

  const fileOf = (name: LinkedName) => allowed(({ linked }) => linked.get(keyOfFile(name)));
  const linksLocal = (source: string) => shown?.local.has(source) ?? false;
  return { build, again, pictureOf, fileOf, linksLocal };
}

export function createDevSite(options: DevSiteOptions): DevSite {
  const { cwd, contentRoot, media, log, keep, collections, assetSource, pictures } = options;
  const { mapper = null, sourceRoots = null, data = null } = options;
  const report = createReporter(log);
  const reportDrafts = createDraftReporter((text) => log(`${TAG} ${text}`));
  const writeTypes = createTypesWriter(cwd, log);
  const draftsFolder = options.drafts ?? draftsFolderOf({ codeRoot: cwd });
  const drafts = localDrafts(draftsFolder);
  let lastCode: SiteCode | null = null;

  async function readCode(): Promise<SiteCode> {
    lastCode = await readSiteCode(cwd);
    return lastCode;
  }

  const newAssets = () => (assetSource === null ? null : new LocalAssets({ source: assetSource, pictures, drafts }));

  async function compile(assets = newAssets()): Promise<BuiltSite> {
    const code = await readCode();
    const { problem, otherIssues } = devSiteIssues(code);
    await writeTypes(code);
    const site = await buildSite({
      cwd,
      contentRoot,
      media,
      siteBlocks: { pack: code.pack, ...(problem ? { problem } : {}) },
      templates: code.templates,
      authoringDefault: code.authoringDefault,
      externalLinks: code.externalLinks,
      mapper,
      sourceRoots,
      references: withEntities(localReferences(code.references), (await collections?.entities()) ?? null),
      data,
      assets,
    });
    report(
      site,
      otherIssues.map((issue) => `${issue.file}: ${issue.message}`),
    );
    reportDrafts(site, assets);
    return { site, code, assets };
  }

  const { build, again, ...now } = withCatalogFiles(compile, () => current());
  const inputs = inputsOf(options, draftsFolder);
  const settleMs = SETTLED_AFTER_MS + 1; // a change is settled once it is older
  // A site whose answer about the media catalog is old, missing or of another server asks again without a changed file.
  const isPresent = async ({ assets }: BuiltSite) => assets === null || (await assets.standing()) === 'present';
  const current = keep ? createKeptBuild({ observe: inputs.site, build, again, isPresent, settleMs }) : () => build();
  return {
    current,
    currentCode: keep ? createKeptBuild({ observe: inputs.code, build: readCode, settleMs }) : readCode,
    lastCode: () => lastCode,
    ...now,
  };
}
