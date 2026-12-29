// The work of `content.validate`: every page and the component descriptor of the
// working files, against the site code in the same place, and the block examples
// (components/<name>/<name>.example.md, src/blocks/render.ts).
import { workspaceRedirects } from '../../redirects/workspace.js';
import { withReserved } from '../../collections/reserved.js';
import { reservedRedirects } from '../../redirects/requests.js';
import { exampleDiagnostics, presetDiagnostics, renderBlockExamples } from '../../blocks/render.js';
import { checkDescriptor, checkUsedComponents } from '../../content/descriptor-check.js';
import { makeDiagnostic } from '../../content/diagnostics.js';
import { COMPONENT_SCHEMAS, type Diagnostic, HTML_CONTRACT, buildSite } from '../../content/index.js';
import { sectionsSourceProblem } from '../../content/site-code.js';
import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { LocalAssets } from '../../catalog/index.js';
import { assetLinkOf } from './asset-link.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { localScrubberFor, scrubberFor } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { workspaceSite } from '../sites/settings.js';
import { pageFileNames } from './page-files.js';
import { workingCode } from './working-code.js';
import { openWorkspaceContent } from './workspace.js';

function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  return a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.code.localeCompare(b.code);
}

/** `suggest`: whether the caller may be told the names of catalog items (../media/access.ts). */
export async function validateWorkspace(runtime: CoreRuntime, site: CoreSite, suggest: boolean) {
  const config = await workspaceSite(runtime, site.id);
  const cwd = config.codeRoot;
  const { siteCode, compile } = await workingCode(config, runtime.contentFolder);
  const content = await openWorkspaceContent(runtime, config);
  // A combined root reports files as `<source-id>/<file>`.
  const filesFrom = content.sourceRoots ? content.root : cwd;
  let built: Awaited<ReturnType<typeof buildSite>>;
  try {
    const reserved = reservedRedirects(siteCode.redirects ?? [], content.sourceRoots);
    if (compile.data) compile.data = withReserved(compile.data, reserved);
    built = await buildSite({
      cwd: filesFrom,
      contentRoot: content.root,
      ...compile,
      mapper: content.mapper,
      sourceRoots: content.sourceRoots,
      assets: new LocalAssets({ source: () => assetLinkOf(runtime, config, suggest) }),
    });
  } finally {
    await content.dispose();
  }
  const descriptor = await checkDescriptor({ cwd, htmlContract: HTML_CONTRACT, schemaNames: Object.keys(COMPONENT_SCHEMAS) });
  // Block definitions: each problem is reported at its block's file.
  for (const issue of siteCode.issues) {
    descriptor.push(makeDiagnostic({ code: issue.code, file: issue.file, line: 1, column: 1, message: `${issue.pointer ? `${issue.pointer}: ` : ''}${issue.message}`, fix: issue.fix }));
  }
  const sourcesProblem = sectionsSourceProblem(siteCode.authoringDefault, config.sources.map((source) => source.plugin));
  if (sourcesProblem !== null) descriptor.push(makeDiagnostic({ code: 'SITE_CONFIG_INVALID', file: SITE_FILE, message: sourcesProblem }));
  descriptor.push(...(await workspaceRedirects(config, runtime.contentFolder, siteCode, built.pages)));
  const used = await checkUsedComponents({ cwd, pages: built.pages });
  const rendered = await renderBlockExamples({ codeRoot: cwd, siteCode });
  const examples = [...exampleDiagnostics(rendered), ...presetDiagnostics(rendered, siteCode.pack)];
  const diagnostics = [...built.diagnostics, ...descriptor, ...used, ...examples].sort(compareDiagnostics);
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 'error').length;
  const local = runtime.answersStayLocal;
  const scrub = local ? localScrubberFor(site.privateValues) : scrubberFor(site.privateValues);
  const scrubMessage = local ? scrub : messageScrub(scrub);
  const names = pageFileNames({ cwd: filesFrom, contentRoot: content.root, scrub, scrubMessage });
  return {
    pages: built.pages.length,
    errors,
    warnings: diagnostics.length - errors,
    provisional: content.provisional,
    diagnostics: diagnostics.map((diagnostic) => ({ ...diagnostic, file: names.file(diagnostic.file), message: names.text(diagnostic.message), fix: diagnostic.fix && names.text(diagnostic.fix) })),
  };
}
