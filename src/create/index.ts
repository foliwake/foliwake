// `foliwake create [<folder>]`: a new site frontend that runs at once with
// `foliwake dev` (local content only) and is ready for a code release.
//
// Order, so that nothing is written unless everything before it held:
//   1. flag values checked;
//   2. answers: flags first; in a terminal, questions for what is missing;
//      otherwise defaults (Ctrl+C in a question: "cancelled", exit 130);
//   3. the destination checked (destination.ts: never Git metadata, never through
//      a link, never over another repository) and the files planned from the
//      engine's starters, validated with the rules of `code prepare` and `page check`;
//   4. the files written as one transaction: on any failure nothing of this run
//      stays, and with --overwrite the original files are put back;
//   5. `git init` and the first commit (when asked; never inside another
//      repository, and not when that cannot be determined).
// Exit status: 0 created; 1 failure (also a failed or skipped-for-doubt Git step:
// the project stays); 2 refused input; 130 cancelled.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

import { cancel } from '@clack/prompts';

import { BRAND } from '../shared/brand.js';
import { nestedRepositories, pathProblems, resolveDestination, writeProject } from './destination.js';
import { engineVersion, projectFiles } from './files.js';
import { writeLocalSchema } from '../blocks/site-kit.js';
import { writeBlockTypes } from '../blocks/types.js';
import { readSiteCode } from '../content/site-code.js';
import { INITIAL_BRANCH, enclosingRepository, initAndCommit } from './git.js';
import { type CreateAnswers, CreateCancelled, type CreateRequest, CreateUsageError, DEFAULT_FOLDER, DEFAULT_TEMPLATE, type ServerEntry, folderProblem, localSiteId, siteIdProblem, templateProblem } from './options.js';
import { type PromptStreams, askConnect, askExisting, askServer, askFolder, askGit, askReact, askSiteId, askStorybook, askTemplate, welcome } from './prompts.js';
import { projectProblems } from './validate.js';
import { trustConfig } from '../shared/config-trust.js';
import { CONFIG_FILE_NAME } from '../sites/config.js';

export { CreateUsageError } from './options.js';
export type { CreateRequest, ServerEntry } from './options.js';

const C = BRAND.command;
export const EXIT_CANCELLED = 130;

/** The nearest existing folder at or above `target` (where Git discovery starts before the folder exists). */
async function nearestExisting(target: string): Promise<string> {
  for (let at = target; ; at = path.dirname(at)) {
    if (existsSync(at) || path.dirname(at) === at) return at;
  }
}

export interface CreateIO {
  cwd: string;
  stdin: Readable & { isTTY?: boolean };
  stdout: Writable & { isTTY?: boolean };
  stderr: Writable;
  env: NodeJS.ProcessEnv;
  /** Prompt streams (default stdin/stdout); tests supply their own. */
  prompts?: PromptStreams;
  /**
   * «Connect to a Foliwake server?»: the CLI's servers, `login`, `site create` and `site link`
   * (src/cli/connect.ts), given by the command, so this module does not depend on the CLI.
   * Absent: the question is not asked.
   */
  connector?: CreateConnector;
}

export interface CreateConnector {
  /** The servers this computer knows (signed in first, the last used first; then signed out of). */
  servers(): Promise<ServerEntry[]>;
  /** FOLIWAKE_SERVER as an origin, or null: then the server question is not asked. */
  presetServer(): string | null;
  /** The origin of a typed address; throws with the reason. */
  origin(typed: string): string;
  /** The device-code sign-in of `login` (prints the code; opens the browser). True when signed in; false on failure or Ctrl+C (printed). */
  signIn(origin: string): Promise<boolean>;
  /** What may be offered there (whether the account may create a site, the sites it may link); null when the server could not say (printed). */
  choices(server: string): Promise<{ mayCreate: boolean; sites: string[] } | null>;
  /**
   * `site create <site>` in `cwd`; its exit status. `server` null: chosen as `site create` does
   * (FOLIWAKE_SERVER, the only signed-in server, else refused). `interactive`: questions allowed.
   */
  create(request: { cwd: string; site: string; server: string | null; interactive: boolean }): Promise<number>;
  /** `site link <site>` in `cwd`; its exit status (as create). */
  link(request: { cwd: string; site: string; server: string | null; interactive: boolean }): Promise<number>;
}

function checkRequest(request: CreateRequest): void {
  const problem =
    (request.folder !== undefined ? folderProblem(request.folder) : null) ??
    (request.template !== undefined ? templateProblem(request.template) : null) ??
    (request.site ? siteIdProblem(request.site) : null) ??
    (request.connect === false && (request.createSite || request.linkSite || request.server !== undefined) ? '--no-connect conflicts with --create-site, --link-site and --server: choose one.' : null);
  if (problem) throw new CreateUsageError(problem);
}

/** A path as a shell word (quoted only when needed). */
export function shellWord(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

async function answer(request: CreateRequest, io: CreateIO, interactive: boolean): Promise<CreateAnswers & { target: string; entries: string[] }> {
  const prompts = io.prompts ?? { input: io.stdin, output: io.stdout };
  if (interactive) welcome(prompts);
  const folder = request.folder ?? (interactive ? await askFolder(prompts) : DEFAULT_FOLDER);
  const { target, state } = await resolveDestination(io.cwd, folder);
  let existing = null;
  const entries = state.kind === 'files' ? state.entries : [];
  if (state.kind === 'files') {
    existing = request.existing ?? (interactive ? await askExisting(prompts, folder, entries) : null);
    if (existing === null) {
      throw new CreateUsageError(`${folder} is not empty (${entries.slice(0, 4).join(', ')}${entries.length > 4 ? ', …' : ''}). Choose a new folder, or pass --overwrite to remove its files (.git is kept) or --keep-existing to add the project next to them.`);
    }
  }
  const template = request.template ?? (interactive ? await askTemplate(prompts) : DEFAULT_TEMPLATE);
  const siteId = request.site !== undefined ? request.site || null : interactive ? await askSiteId(prompts) : null;
  const react = request.react ?? (interactive ? await askReact(prompts) : false);
  const storybook = request.storybook ?? (interactive ? await askStorybook(prompts) : false);
  const git = request.git ?? (interactive ? await askGit(prompts) : true);
  return { folder, target, template, siteId, git, react, storybook, existing, entries };
}

/** Runs `foliwake create`; resolves to the exit status. Throws CreateUsageError for refused input. */
export async function runCreate(request: CreateRequest, io: CreateIO): Promise<number> {
  const out = (text = '') => io.stdout.write(`${text}\n`);
  const err = (text = '') => io.stderr.write(`${text}\n`);
  checkRequest(request);
  const interactive = request.interactive ?? (io.stdin.isTTY === true && io.stdout.isTTY === true);

  let answers;
  try {
    answers = await answer(request, io, interactive);
  } catch (error) {
    if (!(error instanceof CreateCancelled)) throw error;
    if (interactive) cancel(error.message, io.prompts ?? { input: io.stdin, output: io.stdout });
    else err(error.message);
    return EXIT_CANCELLED;
  }
  const { folder, target, template, siteId, existing } = answers;

  const files = await projectFiles({ template, target, siteId, storybook: answers.storybook, react: answers.react });
  const list = (items: string[]) => `${items.slice(0, 6).join(', ')}${items.length > 6 ? ', …' : ''}`;
  if (existing === 'keep') {
    const { taken, unsafe } = await pathProblems(target, files.map((file) => file.path));
    if (unsafe.length) throw new CreateUsageError(`${folder} has ${list(unsafe)} where the project needs a real folder (a symbolic link or a file); nothing is written through links. Nothing was written.`);
    if (taken.length) throw new CreateUsageError(`${folder} already has ${list(taken)}; kept files are never replaced. Nothing was written. Use --overwrite to remove the existing files, or another folder.`);
  }
  if (existing === 'clear') {
    const repositories = await nestedRepositories(target);
    if (repositories.length) throw new CreateUsageError(`${folder} contains Git repositories (${list(repositories)}); --overwrite never removes a repository. Move them out or choose another folder. Nothing was changed.`);
  }
  const problems = await projectProblems(files);
  if (problems.length) {
    err(`The ${template} template of this engine does not pass its own checks, so nothing was written. Please report this:`);
    for (const problem of problems) err(`  ${problem}`);
    return 1;
  }

  const repository = answers.git ? await enclosingRepository(await nearestExisting(target), io.env) : null;
  const written = await writeProject(target, files, existing);
  // The block definitions name this file in `$schema`, for editors; .foliwake/ is git-ignored, so it is not committed.
  const schemaProblem = await writeLocalSchema(target).then(() => null, (error: Error) => error.message);
  // The module `@foliwake/block-kit` and the blocks' types for editors (jsconfig.json maps the specifier there); git-ignored too.
  const typesProblem = await readSiteCode(target).then((code) => writeBlockTypes(target, code.pack)).then(() => null, (error: Error) => error.message);

  const version = await engineVersion();
  let gitLine: string;
  let gitHelp: string | null = null;
  let code = 0;
  // How to make the first commit by hand: only the project's files when the folder also holds
  // other files (kept ones, or replaced ones that could not be deleted), never `git add -A` then.
  const others = existing === 'keep' || written.leftover !== null;
  const stageCommand = others ? `git add -- ${files.map((file) => shellWord(file.path)).join(' ')}` : 'git add -A';
  const firstCommit = `run \`git init -b ${INITIAL_BRANCH}\`, \`${stageCommand}\`${others ? ' (only the project\'s files; the other files in the folder stay out)' : ''} and \`git commit -m "Create the site"\` in the folder.`;
  const notes: string[] = [];
  if (schemaProblem) notes.push(`The JSON Schema for editors was not written (${schemaProblem}); run \`${C} blocks schema\` in the folder.`);
  if (typesProblem) notes.push(`The block types for editors were not written (${typesProblem}); \`${C} dev\` writes them.`);
  if (written.leftover) {
    code = 1;
    notes.push(`Cleanup incomplete: the project was created, but some of the replaced files could not be deleted (${written.leftover.reason}); they are in ${written.leftover.folder}. Delete that folder yourself; it is not committed.`);
  }
  // The configuration create just wrote is trusted for commands in its folder (config-trust.ts).
  try {
    trustConfig(path.join(target, CONFIG_FILE_NAME), io.env);
    notes.push(`Trusted ./${CONFIG_FILE_NAME} on this computer (written by create; commands in the folder use it).`);
  } catch (error) {
    code = 1;
    notes.push(`Trust FAILED (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}): run \`${C} config trust\` in the folder before \`${C} dev\`.`);
  }
  if (!answers.git) gitLine = 'Git: skipped. A code release is made from a commit: run `git init` and commit when you are ready.';
  else if (repository?.kind === 'inside') gitLine = `Git: ${folder} is inside the repository ${repository.top}; no repository was created and nothing was committed. Review and commit the new files there.`;
  else if (repository?.kind === 'unknown') {
    code = 1;
    gitLine = `Git: skipped: could not tell whether ${folder} is inside another repository (${repository.reason}), so no repository was created and nothing was committed.`;
    gitHelp = `Check with \`git -C ${shellWord(folder)} rev-parse --show-toplevel\`. Inside a repository: commit the new files there. Otherwise ${firstCommit}`;
  }
  else {
    const commit = await initAndCommit(target, files.map((file) => file.path), `Create the site with ${C} create (template ${template}, ${BRAND.displayName} ${version})`, io.env);
    if (commit.ok) gitLine = `Git: new repository (branch ${INITIAL_BRANCH}), first commit ${commit.sha.slice(0, 7)}.`;
    else {
      code = 1;
      gitLine = `Git: FAILED at \`git ${commit.step}\`: ${commit.reason}`;
      gitHelp =
        commit.step === 'commit'
          ? 'The project\'s files are staged (nothing else). Fix the problem above (for a missing identity: `git config --global user.name …` and `user.email …`), then run `git commit -m "Create the site"` in the folder.'
          : `Fix the problem above, then ${firstCommit}`;
    }
  }

  const relative = path.relative(io.cwd, path.resolve(io.cwd, folder));
  const shown = relative === '' ? '.' : relative.startsWith('..') ? target : relative;
  out();
  out(`Created ${shown} (template ${template}${answers.react ? ', React' : ''}, ${BRAND.displayName} ${version}${siteId ? `, site id ${siteId}` : ''}).`);
  out(gitLine);
  for (const note of notes) out(note);
  if (gitHelp) err(`The project files are complete and checked. ${gitHelp}`);
  out();
  out('Next:');
  if (relative !== '') out(`  cd ${shellWord(shown)}`);
  out(`  ${C} dev --watch`);
  out('  open http://127.0.0.1:3000/   (blocks and their examples: /_dev/blocks)');
  if (answers.react) out(`  ${C} blocks new <name> --react   (a block that renders with the vendored React)`);
  if (answers.storybook) out('  npm install && npm run stories   (Storybook of the blocks)');
  out();
  const committed = answers.git && repository?.kind === 'none' && code === 0;
  const connected = await maybeConnect(request, io, { interactive, committed, target, siteId: answers.siteId });
  if (connected === null) out(`To publish it: sign in with \`${C} login\`, then run \`${C} site create <id>\` (or \`${C} site link <id>\` for an existing site) in the folder (README.md, "Connect to a Foliwake server").`);
  return connected === null || connected === 0 ? code : connected;
}

/**
 * «Connect to a Foliwake server?». In a terminal: which server (each signed in to, those signed
 * out of, another one, or not now; not asked with --server or FOLIWAKE_SERVER), the sign-in when
 * it is needed (as `login`), then a new site (offered to admins), an existing one, or not now.
 * Without a terminal: only --create-site or --link-site, on the server `site create` would choose.
 * Runs the same code as `site create` and `site link` in the new folder. Null when nothing ran
 * (not now, a cancelled or failed sign-in, a server that could not answer): the project stays.
 */
async function maybeConnect(request: CreateRequest, io: CreateIO, { interactive, committed, target, siteId }: { interactive: boolean; committed: boolean; target: string; siteId: string | null }): Promise<number | null> {
  const connector = io.connector;
  if (request.connect === false || !connector) return null;
  const site = siteId ?? localSiteId(null, target);
  const run = (server: string | null) =>
    request.linkSite ? connector.link({ cwd: target, site: request.linkSite, server, interactive }) : connector.create({ cwd: target, site, server, interactive });
  const asked = request.createSite || request.linkSite;
  if (!interactive) return asked ? run(request.server ?? null) : null;

  const prompts = io.prompts ?? { input: io.stdin, output: io.stdout };
  const known = await connector.servers();
  const server = request.server ?? connector.presetServer() ?? (await askServer(prompts, known, (typed) => connector.origin(typed)));
  if (server === null) return null;
  if (!known.some((entry) => entry.origin === server && entry.signedIn)) {
    io.stdout.write(`\nSigning in to ${server} (as \`${C} login ${server}\`).\n`);
    if (!(await connector.signIn(server))) return null;
  }
  if (asked) return run(server);
  // Linking needs no commit; a new site without one waits for its first code (site create says so).
  if (!committed) io.stdout.write(`There is no first commit: a new site gets no code until \`${C} code prepare\` on the server.\n`);
  const choices = await connector.choices(server);
  if (!choices) return null;
  const answer = await askConnect(prompts, { server, site, ...choices });
  if (!answer) return null;
  io.stdout.write('\n');
  return 'create' in answer ? connector.create({ cwd: target, site: answer.create, server, interactive }) : connector.link({ cwd: target, site: answer.link, server, interactive });
}
