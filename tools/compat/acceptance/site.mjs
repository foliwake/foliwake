// Compiles one site with one engine, as `foliwake page check` and `code prepare` read it: every page (body,
// diagnostics, the rest of its result), the site's own diagnostics, its block examples, its block pack and its
// code release record. Nothing is written into the site: state and the image cache go to `workDir`.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { codeInputs } from './code-inputs.mjs';
import { listDiff } from './diff.mjs';

/**
 * A configured site with its state in `workDir`, so the harness never touches the site's own state.
 * Only working-folder sources (local Markdown) can be read this way: a synced source needs its snapshots.
 */
async function configuredSite(engine, spec, workDir) {
  const raw = JSON.parse(await readFile(spec.config, 'utf8'));
  if (!Array.isArray(raw.sites)) throw new Error(`${spec.config}: no "sites" list`);
  const sites = raw.sites.map((site, index) => ({ ...site, stateDir: path.join(workDir, `state-${index}`) }));
  const project = await engine.config.parseProjectConfig({ raw: { ...raw, sites }, file: spec.config });
  const site = engine.config.chooseSite(project, spec.site ?? null);
  return {
    codeRoot: site.codeRoot,
    data: site.data ?? null,
    sourcePlugins: site.sources.map((source) => source.plugin),
    openContent: () => engine.siteContent.openSiteContentRoot(site),
  };
}

/** A folder holding its code and a `content/` folder, like the engine's content fixtures. */
function folderSite(engine, spec) {
  return {
    codeRoot: spec.root,
    data: null,
    sourcePlugins: ['local-markdown'],
    openContent: async () => engine.siteContent.fixedRoot(path.join(spec.root, 'content')),
  };
}

function mediaProvider(engine, contentRoot, data, workDir) {
  const limits = engine.sizeLimits.imageLimitsOf(data);
  return engine.media.createLocalMediaProvider({ contentRoot, cacheDir: path.join(workDir, 'media'), limits });
}

function buildPages(engine, target, siteCode, content, workDir) {
  return engine.content.buildSite({
    // A combined root reports files as `<source-id>/<file>` (core/content/validate.ts).
    cwd: content.sourceRoots ? content.root : target.codeRoot,
    contentRoot: content.root,
    media: mediaProvider(engine, content.root, target.data, workDir),
    siteBlocks: { pack: siteCode.pack },
    templates: siteCode.templates,
    authoringDefault: siteCode.authoringDefault,
    externalLinks: siteCode.externalLinks,
    mapper: content.mapper,
    sourceRoots: content.sourceRoots,
    references: engine.references.localReferences(siteCode.references),
    data: target.data,
  });
}

/** A page result split into what the harness compares separately. */
function pageEntry(page) {
  const { body, diagnostics, ...result } = page;
  return { body, diagnostics, result };
}

function pagesBySource(pages) {
  return Object.fromEntries(pages.map((page) => [page.source, pageEntry(page)]));
}

function siteCodeDiagnostics(engine, siteCode) {
  return siteCode.issues.map((issue) =>
    engine.diagnostics.makeDiagnostic({
      code: issue.code,
      file: issue.file,
      line: 1,
      column: 1,
      message: `${issue.pointer ? `${issue.pointer}: ` : ''}${issue.message}`,
      fix: issue.fix,
    }),
  );
}

function sourcesDiagnostics(engine, siteCode, target) {
  const problem = engine.siteCode.sectionsSourceProblem(siteCode.authoringDefault, target.sourcePlugins);
  if (problem === null) return [];
  return [engine.diagnostics.makeDiagnostic({ code: 'SITE_CONFIG_INVALID', file: 'site.yaml', message: problem })];
}

/** A content folder that cannot be read compiles no page: that site cannot be compared at all. */
function assertContentRead(built) {
  const failed = built.diagnostics.find((diagnostic) => diagnostic.code === 'CONTENT_READ_FAILED');
  if (failed) throw new Error(`${failed.code} ${failed.file}: ${failed.message}`);
}

/** Diagnostics of the build that no page carries. */
function buildOnlyDiagnostics(built) {
  const found = [];
  const pageDiagnostics = built.pages.flatMap((page) => page.diagnostics);
  listDiff(pageDiagnostics, built.diagnostics, (change, value) => {
    if (change === 'added') found.push(value);
  });
  return found;
}

/** The diagnostics `page check` adds to the pages' own: descriptor, definitions, sources, used blocks, examples. */
async function siteDiagnostics(engine, { target, siteCode, built, rendered }) {
  const { COMPONENT_SCHEMAS, HTML_CONTRACT } = engine.content;
  const cwd = target.codeRoot;
  const schemaNames = Object.keys(COMPONENT_SCHEMAS);
  return [
    ...buildOnlyDiagnostics(built),
    ...(await engine.descriptorCheck.checkDescriptor({ cwd, htmlContract: HTML_CONTRACT, schemaNames })),
    ...siteCodeDiagnostics(engine, siteCode),
    ...sourcesDiagnostics(engine, siteCode, target),
    ...(await engine.descriptorCheck.checkUsedComponents({ cwd, pages: built.pages })),
    ...engine.examples.exampleDiagnostics(rendered),
    ...engine.examples.presetDiagnostics(rendered, siteCode.pack),
  ];
}

/** The pack digest, every block signature and blocks.json as a code release stores it. */
function blocksOf(engine, siteCode) {
  if (!siteCode.pack) return { packDigest: null, signatures: {}, blocksJson: null };
  const signatures = Object.fromEntries([...siteCode.pack.blocks].map(([name, block]) => [name, block.signature]));
  return { packDigest: siteCode.pack.digest, signatures, blocksJson: siteCode.definitions };
}

/** The code release the engine would prepare from the code root's files (its record, ID and problems). */
async function releaseOf(engine, codeRoot) {
  const inputs = await codeInputs(codeRoot, engine.git);
  const htmlContract = engine.content.HTML_CONTRACT;
  const built = await engine.code.buildCodeRelease({ inputs, htmlContract });
  if (built.problems) return { id: null, record: null, problems: built.problems };
  return { id: engine.records.codeReleaseId(built.record), record: built.record, problems: [] };
}

/** Everything the harness compares for one site, as compiled by `engine`. */
export async function compileSite(engine, spec, workDir) {
  const target = spec.config ? await configuredSite(engine, spec, workDir) : folderSite(engine, spec);
  const siteCode = await engine.siteCode.readSiteCode(target.codeRoot);
  const content = await target.openContent();
  try {
    const built = await buildPages(engine, target, siteCode, content, workDir);
    assertContentRead(built);
    const rendered = await engine.examples.renderBlockExamples({ codeRoot: target.codeRoot, siteCode });
    return {
      pages: pagesBySource(built.pages),
      diagnostics: await siteDiagnostics(engine, { target, siteCode, built, rendered }),
      examples: rendered,
      blocks: blocksOf(engine, siteCode),
      release: await releaseOf(engine, target.codeRoot),
    };
  } finally {
    await content.dispose();
  }
}
