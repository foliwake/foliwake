// `git-markdown`: Foliwake Markdown and its images from one branch of a GitHub or GitLab repository, read
// through the engine-owned Git acquisition. In create() — and only there — the plugin declares its repository
// with `ctx.requestRepository(...)` (authorization by REFERENCE to its `token` credential; the value is never
// passed). It starts no process, opens no connection, writes no file and never uses op.fetch for Git.
import type { RepositoryRequest, SessionContext, SourcePlugin } from 'foliwake/plugin-api';

import { driveClientFor } from './drive-client.js';
import { createDriveArt } from './drive-art.js';
import { SETTLE } from './drive-download.js';
import type { SettleTiming } from './drive-files.js';
import { dataIncludeExtensions } from './data-files.js';
import { tableIncludePaths } from './table-files.js';
import { descriptor, INCLUDE } from './descriptor.js';
import { codedError, isRecord } from './failures.js';
import { createSession } from './session.js';
import { readSettings, settingsProblems, type GitSettings } from './settings.js';

export { descriptor, GIT_MARKDOWN_ID, GIT_MARKDOWN_NORMALIZATION, INCLUDE } from './descriptor.js';
export { isHidden } from './paths.js';

/**
 * What the engine downloads for this source: with driveImages also `*.json` (the source's art manifest); on a
 * site with data files also their types (data-files.ts), each once. Without data files the list is as it was.
 */
type Downloads = Pick<SessionContext, 'dataExtensions' | 'tableFiles' | 'waitingTableFiles'>;

/** The table files the live code names, downloaded exactly; waiting-only ones are read apart (table-files.ts). */
function livePaths(ctx: Downloads): { paths?: string[] } {
  const paths = tableIncludePaths(ctx.tableFiles, ctx.waitingTableFiles);
  return paths.length > 0 ? { paths } : {};
}

function includedExtensions(settings: GitSettings, ctx: Downloads): string[] {
  const art = settings.driveImages ? ['.json'] : [];
  const data = dataIncludeExtensions(ctx.dataExtensions);
  return [...new Set([...INCLUDE.extensions, ...art, ...data])];
}

/** The repository request of a source: authorization by reference to `token` when it is set. */
function repositoryRequest(
  typed: GitSettings,
  hasToken: boolean,
  ctx: Downloads = {},
): RepositoryRequest {
  const username = typed.username === null ? {} : { username: typed.username };
  return {
    kind: 'git',
    repository: typed.repository,
    ref: { kind: 'branch', name: typed.branch },
    subfolder: typed.subfolder,
    auth: hasToken ? { credential: 'token', ...username } : null,
    provider: typed.provider,
    // With driveImages the source's art manifest (`*.json`) is read from the commit too.
    include: { extensions: includedExtensions(typed, ctx), hidden: INCLUDE.hidden, ...livePaths(ctx) },
  };
}

/**
 * Declares the repository, during create() and only here. Without requestRepository the session is created
 * but every operation fails with SOURCE_UNSUPPORTED; an engine refusal (SOURCE_CONFIG_INVALID /
 * SOURCE_UNSUPPORTED) is thrown from create(). Returns whether the request was made.
 */
function requestRepository(typed: GitSettings, ctx: SessionContext): boolean {
  if (typeof ctx.requestRepository !== 'function') return false;
  const hasToken = typeof ctx.credentials.token === 'string' && ctx.credentials.token !== '';
  ctx.requestRepository(repositoryRequest(typed, hasToken, ctx));
  if (!hasToken && typed.username !== null) {
    const warning = '"username" is set but no token is configured; the repository is read anonymously';
    ctx.logger.warn(`git-markdown ${ctx.sourceId}: ${warning}`);
  }
  return true;
}

/**
 * Builds the plugin (index.ts). `settle`: how an image still being saved to the Drive art folder is
 * downloaded again (attempts and pause; default 3 downloads, 4 s apart) — a test seam, the
 * registry passes nothing.
 */
export function buildPlugin({ settle = SETTLE }: { settle?: SettleTiming } = {}): SourcePlugin {
  return {
    descriptor,
    validateConfig(settings) {
      const problems = settingsProblems(isRecord(settings) ? settings : {});
      return problems.length === 0 ? { ok: true } : { ok: false, diagnostics: problems };
    },
    async create(settings, ctx) {
      const problems = settingsProblems(settings);
      if (problems.length > 0) {
        const fields = problems.map((p) => p.field).join(', ');
        throw codedError('SOURCE_CONFIG_INVALID', `git-markdown: invalid settings (${fields})`);
      }
      const typed = readSettings(settings);
      const requested = requestRepository(typed, ctx);
      const config = typed.driveImages;
      const driveArt = config ? createDriveArt(config, await driveClientFor(config, ctx), settle) : null;
      return createSession(typed, ctx, requested, driveArt);
    },
  };
}
