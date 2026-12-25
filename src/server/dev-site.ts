// The working site of `foliwake dev`: the pages compiled against the site code of the working directory. With
// `keep` (`--watch`) a build is kept until one of the files it read changes, and requests that come together share
// one (kept-build.ts); without it every call reads and builds everything.
import path from 'node:path';

import { BRAND, stateDir } from '@foliwake/release-formats/brand';

import type { LocalAssets } from '../catalog/index.js';
import { writeBlockTypes } from '../blocks/types.js';
import { withEntities } from '../collections/local-entities.js';
import { type BuildSiteOptions, type SiteResult, buildSite, formatDiagnostic } from '../content/index.js';
import { localReferences } from '../content/reference-resolve.js';
import { type SiteCode, readSiteCode } from '../content/site-code.js';
import { CODE_ROOTS, CODE_ROOT_FILES } from '../publish/git.js';
import type { DevServerOptions } from './dev-options.js';
import { devSiteIssues } from './dev-site-issues.js';
import { type ObservedInputs, createKeptBuild } from './kept-build.js';
import { type ObservedTree, SETTLED_AFTER_MS, observeFiles } from './observed-files.js';

const TAG = `[${BRAND.command}]`;

/** The pages and the site code they were compiled against. */
export interface BuiltSite {
  site: SiteResult;
  code: SiteCode;
}

export interface DevSite {
  /** The site as the working files are now. */
  current(): Promise<BuiltSite>;
  /** The site code as the working files are now, without building pages. */
  currentCode(): Promise<SiteCode>;
  /** The site code read last; null before the first read. */
  lastCode(): SiteCode | null;
}

export interface DevSiteOptions extends Pick<DevServerOptions, 'mapper' | 'sourceRoots' | 'data' | 'collections'> {
  cwd: string;
  contentRoot: string;
  media: BuildSiteOptions['media'];
  /** The items of the media catalog the pages name; null: none can be named. */
  assets?: LocalAssets | null;
  log: (text: string) => void;
  keep: boolean;
}

/** What a build reads, observed without reading it. */
function inputsOf({ cwd, contentRoot, collections, assets }: DevSiteOptions) {
  const codeTrees = CODE_ROOTS.map((root): ObservedTree => ({ root: path.join(cwd, root), followLinks: true }));
  const codeFiles = CODE_ROOT_FILES.map((file) => path.join(cwd, file));
  // Pages and what they link are read inside the content root only, and links to folders are not listed for pages.
  const content: ObservedTree = { root: contentRoot, followLinks: false };
  // The state folder is written by the build itself (image variants, block types).
  const ignored = {
    ignoredNames: new Set(['.git', '.DS_Store', BRAND.stateDirName]),
    ignoredPaths: new Set([stateDir(cwd)]),
  };
  return {
    code: (): ObservedInputs => observeFiles({ trees: codeTrees, files: codeFiles, ...ignored }),
    async site(): Promise<ObservedInputs> {
      const tables = (await collections?.inputs()) ?? [];
      // An item of the media catalog is an input no file shows: asked again once its answer is old (catalog/local).
      const items = (await assets?.renewed()) ?? 0;
      const files = observeFiles({ trees: [...codeTrees, content], files: [...codeFiles, ...tables], ...ignored });
      return items === 0 ? files : { ...files, key: `${files.key}:${items}` };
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

export function createDevSite(options: DevSiteOptions): DevSite {
  const { cwd, contentRoot, media, log, keep, collections, assets = null } = options;
  const { mapper = null, sourceRoots = null, data = null } = options;
  const report = createReporter(log);
  const writeTypes = createTypesWriter(cwd, log);
  let lastCode: SiteCode | null = null;

  async function readCode(): Promise<SiteCode> {
    lastCode = await readSiteCode(cwd);
    return lastCode;
  }

  async function build(): Promise<BuiltSite> {
    const code = await readCode();
    await assets?.renewed(); // also when nothing is kept: every build then starts with answers that are not old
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
    return { site, code };
  }

  const inputs = inputsOf(options);
  const settleMs = SETTLED_AFTER_MS + 1; // a change is settled once it is older
  return {
    current: keep ? createKeptBuild({ observe: inputs.site, build, settleMs }) : build,
    currentCode: keep ? createKeptBuild({ observe: inputs.code, build: readCode, settleMs }) : readCode,
    lastCode: () => lastCode,
  };
}
