// What an import is measured against: live, as it is. A plan stands on a chain the server and the folder can each tell:
// the folder is what the site's preview was made from, that preview made every page of the source anew, and each of
// those pages is on live the same. So the HTML the engine makes of this folder now is the HTML on live, and the pages
// rewritten to names of the catalog have to give it again, byte for byte (verify.ts).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { SourceConfig } from '../sources/config.js';
import type { Inventory } from './inventory.js';
import type { PlanBody, Problem } from './plan.js';
import type { ChannelChanges, ImportServer, SourcePages } from './server.js';

export type Baseline = Pick<PlanBody, 'live' | 'preview' | 'pages'> & { revision: string | null; problems: Problem[] };

const problem = (code: string, message: string): Problem => ({ code, message });

const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const run = promisify(execFile);

/** What git answers in the folder; null when it fails. */
async function git(folder: string, ...words: string[]): Promise<string | null> {
  const options = { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 };
  return run('git', ['-C', folder, ...words], options).then(
    ({ stdout }) => stdout.trim(),
    () => null,
  );
}

/** Why the folder is not the source's folder at the commit; null: it is. */
async function commitProblem(folder: string, commit: string, subfolder: string): Promise<string | null> {
  const prefix = await git(folder, 'rev-parse', '--show-prefix');
  if (prefix === null) return `${folder} is no git working copy, and the preview was made from the commit ${commit}`;
  if (prefix !== (subfolder === '' ? '' : `${subfolder}/`)) {
    return `${folder} is "${prefix}" of its repository, and the source reads "${subfolder}/"`;
  }
  if ((await git(folder, 'cat-file', '-t', commit)) !== 'commit') {
    return `the preview was made from the commit ${commit}, which this working copy does not have; run \`git fetch\``;
  }
  const isSame = (await git(folder, 'diff', '--quiet', commit, '--', '.')) !== null;
  // Ignored ones too: they are pages here.
  const extra = await git(folder, 'ls-files', '--others', '--', '*.md');
  return isSame && extra === ''
    ? null
    : `the preview was made from the commit ${commit}, and ${folder} differs from it`;
}

/** Why the pages of the folder are not the text the preview was made from; null: they are. */
function textProblem({ pages }: Inventory, preview: SourcePages): string | null {
  const made = new Map(preview.pages.map(({ path, markdown }) => [path, markdown]));
  const other = pages.filter(({ path, sha256 }) => path !== null && made.get(path) !== `sha256:${sha256}`);
  if (other.length === 0) return null;
  const names = other.map(({ source }) => source).join(', ');
  return `the preview was not made from this text, or the server cannot tell: ${names}`;
}

async function folderProblem(source: SourceConfig, inventory: Inventory, preview: SourcePages) {
  const revision = preview.made?.revision ?? null;
  if (revision === null || !COMMIT.test(revision)) return textProblem(inventory, preview);
  const { subfolder = '' } = source.settings as { subfolder?: string };
  return commitProblem(inventory.root, revision, subfolder.replace(/^\/+|\/+$/g, ''));
}

/** The pages only the folder or only the preview has. */
function unmatched({ pages }: Inventory, preview: SourcePages): string[] {
  const here = new Set(pages.flatMap(({ path }) => (path === null ? [] : [path])));
  const there = new Set(preview.pages.map(({ path }) => path));
  const onlyHere = [...here].filter((path) => !there.has(path)).map((path) => `${path} is not in the preview`);
  const onlyThere = [...there].filter((path) => !here.has(path)).map((path) => `${path} is not in the folder`);
  return [...onlyHere, ...onlyThere];
}

/** The pages of the source that live does not have as the preview has them. */
function notAsLive({ changed, onlyLive }: ChannelChanges, preview: SourcePages, live: SourcePages): string[] {
  const differs = new Set([...changed, ...onlyLive]);
  const pages = new Map([...live.pages, ...preview.pages].map(({ id, path }) => [id, path]));
  return [...pages].filter(([id]) => differs.has(id)).map(([, path]) => path);
}

const PUBLISH_FIRST = 'Sync and preview the source, publish it, then make a new plan';

export async function readBaseline(
  server: ImportServer,
  source: SourceConfig,
  inventory: Inventory,
): Promise<Baseline> {
  const preview = await server.pages('preview', source.id);
  const live = await server.pages('live', source.id);
  const revision = preview.made?.revision ?? null;
  const found = { live: live.release, preview: preview.release, revision };
  if (preview.release === null || live.release === null) {
    const missing = preview.release === null ? 'no preview' : 'no live release';
    return { ...found, pages: [], problems: [problem('NOT_LIVE', `The site has ${missing}. ${PUBLISH_FIRST}.`)] };
  }
  const changes = await server.changes(preview.release);
  const problems = notAsLive(changes, preview, live).map((path) =>
    problem('PAGE_NOT_AS_LIVE', `${path} is not on live as it is in the preview. ${PUBLISH_FIRST}.`),
  );
  if (changes.live !== live.release) problems.push(problem('SITE_CHANGED', 'The site was published just now.'));
  if (preview.made?.whole !== true) {
    const why = 'The preview did not make every page of the source anew';
    problems.push(problem('PREVIEW_NOT_WHOLE', `${why}. Preview the whole site, publish what differs, then plan.`));
  }
  const other = await folderProblem(source, inventory, preview);
  if (other !== null) problems.push(problem('FOLDER_NOT_PREVIEWED', `This folder is not proven: ${other}.`));
  problems.push(...unmatched(inventory, preview).map((why) => problem('PAGES_DIFFER', `${why}. ${PUBLISH_FIRST}.`)));
  const pages = preview.pages.map(({ id, path, body }) => ({ id, path, body }));
  return { ...found, pages, problems } as Baseline;
}
