// `foliwake create`: the new project is checked before anything is written, so
// a broken starter never reaches a user:
//  - its code with buildCodeRelease, the validator `code prepare` uses, over
//    exactly the files a code release captures (isCapturedInput);
//  - its pages with the reading of `page check` (content.validate), in a
//    private staging folder that is removed afterwards.
// Warnings count as problems here: a starter must be clean.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { checkDescriptor, checkUsedComponents } from '../content/descriptor-check.js';
import { formatDiagnostic } from '../content/diagnostics.js';
import { COMPONENT_SCHEMAS, HTML_CONTRACT, buildSite } from '../content/index.js';
import { readSiteCode } from '../content/site-code.js';
import { localReferences } from '../content/reference-resolve.js';
import { buildCodeRelease } from '../publish/code.js';
import { isCapturedInput } from '../publish/git.js';
import type { ProjectFile } from './files.js';

async function codeProblems(files: readonly ProjectFile[]): Promise<string[]> {
  const inputs = new Map(files.filter((file) => isCapturedInput(file.path)).map((file) => [file.path, file.bytes]));
  const build = await buildCodeRelease({ inputs, htmlContract: HTML_CONTRACT });
  return [...(build.problems ?? []), ...build.warnings.map(formatDiagnostic)].map((problem) => `code release: ${problem}`);
}

async function pageProblems(files: readonly ProjectFile[]): Promise<string[]> {
  const staging = await mkdtemp(path.join(os.tmpdir(), 'foliwake-create-'));
  try {
    for (const file of files) {
      const absolute = path.join(staging, ...file.path.split('/'));
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, file.bytes);
    }
    const siteCode = await readSiteCode(staging);
    const built = await buildSite({
      cwd: staging,
      contentRoot: path.join(staging, 'content'),
      siteBlocks: { pack: siteCode.pack },
      templates: siteCode.templates,
      authoringDefault: siteCode.authoringDefault,
      references: localReferences(siteCode.references),
    });
    const descriptor = await checkDescriptor({ cwd: staging, htmlContract: HTML_CONTRACT, schemaNames: Object.keys(COMPONENT_SCHEMAS) });
    const used = await checkUsedComponents({ cwd: staging, pages: built.pages });
    const problems = [...built.diagnostics, ...descriptor, ...used].map(formatDiagnostic);
    for (const issue of siteCode.issues) problems.push(`${issue.code} ${issue.file}${issue.pointer}: ${issue.message}`);
    if (built.pages.length === 0) problems.push('no pages in content/');
    return problems.map((problem) => `pages: ${problem}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Every problem of the project's code and pages; empty when it is clean. */
export async function projectProblems(files: readonly ProjectFile[]): Promise<string[]> {
  return [...(await codeProblems(files)), ...(await pageProblems(files))];
}
