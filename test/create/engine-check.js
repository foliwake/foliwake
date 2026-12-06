// This engine's own checks over the files of a new project, as create-foliwake plans them
// (`projectFiles`). create-foliwake checks a project's code with @foliwake/site-check before it
// writes anything; rendering the starters' pages is left to the engine, so it is done here:
//  - the code with buildCodeRelease, the validator `code prepare` uses, over exactly the files a
//    code release captures (isCapturedInput);
//  - the pages with the reading of `page check` (content.validate), in a private staging folder
//    that is removed afterwards.
// Warnings count as problems here: a starter must be clean.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { checkDescriptor, checkUsedComponents } from '../../dist/content/descriptor-check.js';
import { formatDiagnostic } from '../../dist/content/diagnostics.js';
import { COMPONENT_SCHEMAS, HTML_CONTRACT, buildSite } from '../../dist/content/index.js';
import { localReferences } from '../../dist/content/reference-resolve.js';
import { readSiteCode } from '../../dist/content/site-code.js';
import { buildCodeRelease } from '../../dist/publish/code.js';
import { isCapturedInput } from '../../dist/publish/git.js';

/** The files a code release captures, as its inputs. */
export function releaseInputs(files) {
  return new Map(files.filter((file) => isCapturedInput(file.path)).map((file) => [file.path, file.bytes]));
}

async function codeProblems(files) {
  const build = await buildCodeRelease({ inputs: releaseInputs(files), htmlContract: HTML_CONTRACT });
  const problems = [...(build.problems ?? []), ...build.warnings.map(formatDiagnostic)];
  return problems.map((problem) => `code release: ${problem}`);
}

/** The project's files written to a new temporary folder; the caller removes it. */
export async function writeFiles(files) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'foliwake-create-check-'));
  for (const file of files) {
    const absolute = path.join(folder, ...file.path.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, file.bytes);
  }
  return folder;
}

async function siteProblems(staging) {
  const siteCode = await readSiteCode(staging);
  const built = await buildSite({
    cwd: staging,
    contentRoot: path.join(staging, 'content'),
    siteBlocks: { pack: siteCode.pack },
    templates: siteCode.templates,
    authoringDefault: siteCode.authoringDefault,
    references: localReferences(siteCode.references),
  });
  const schemaNames = Object.keys(COMPONENT_SCHEMAS);
  const descriptor = await checkDescriptor({ cwd: staging, htmlContract: HTML_CONTRACT, schemaNames });
  const used = await checkUsedComponents({ cwd: staging, pages: built.pages });
  const problems = [...built.diagnostics, ...descriptor, ...used].map(formatDiagnostic);
  for (const issue of siteCode.issues) problems.push(`${issue.code} ${issue.file}${issue.pointer}: ${issue.message}`);
  if (built.pages.length === 0) problems.push('no pages in content/');
  return problems;
}

async function pageProblems(files) {
  const staging = await writeFiles(files);
  try {
    return (await siteProblems(staging)).map((problem) => `pages: ${problem}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Every problem this engine finds in the project's code and pages; empty when it is clean. */
export async function engineProblems(files) {
  return [...(await codeProblems(files)), ...(await pageProblems(files))];
}
